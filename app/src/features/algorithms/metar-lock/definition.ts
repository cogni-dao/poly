// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/definition`
 * Purpose: Pure `AlgorithmDefinition`, strict Zod schemas (15 unit-bearing
 *   config knobs, 24–26 split/join input fields), and plugin registration for
 *   `poly.metar-lock`.
 * Scope: Pure validation and decision adapter only. Zero I/O, zero clocks.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   https://poly.cognidao.org/knowledge/contrib-poly-flock-leader-conductor-510a2a70,
 *   work/items/story.5073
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
import { METAR_LOCK_CONTROL } from "./control";
import { projectMetarLockTrace } from "./market-trace";
import { METAR_LOCK_INPUT_CONTRACT } from "./planner/input-split";
import {
	HARD_UPPER_TAIL_BAN_PRICE,
	MAX_METAR_OBS_COUNT,
	METAR_LOCK_ALGORITHM_ID,
	METAR_LOCK_CODE_VERSION,
	METAR_LOCK_CONFIG_CONTRACT,
	type MetarLockConfig,
	planMetarLockOrders,
} from "./planner/plan";
import {
	type MetarDailyLowConfig,
	type MetarDailyLowInput,
	planMetarDailyLowOrders,
} from "./post-trough";
import {
	joinMetarDailyLowInput,
	MetarDailyLowConfigSchema,
	type MetarDailyLowRunFacts,
	type MetarDailyLowSplitFacts,
	splitMetarDailyLowInput,
} from "./post-trough-schema";
import { METAR_LOCK_ALL_REASON_CLASSES } from "./reason-classes";

const finiteNumber = z.number().finite();
const nullableFinite = finiteNumber.nullable();

export const MetarLockDailyHighConfigSchema = z
	.object({
		temperatureMode: z.literal("daily_high").optional(),
		executionMode: z.enum(["maker_only", "diagnostic_cross"]),
		enableEliminatedNo: z.boolean(),
		enablePostPeakAboveNo: z.boolean(),
		enablePostPeakWinnerYes: z.boolean(),
		postPeakMinLocalHour: finiteNumber.min(0).max(23),
		postPeakMinHoursSinceHigh: finiteNumber.min(0).max(12),
		postPeakMinDropC: finiteNumber.positive(),
		postPeakMinDropF: finiteNumber.positive(),
		postPeakAboveMargin: z.number().int().min(1),
		minEntryPrice: finiteNumber.min(0.5).max(0.95),
		maxEntryPrice: finiteNumber.gt(0.5).lt(HARD_UPPER_TAIL_BAN_PRICE),
		maxLockAgeSec: finiteNumber.positive(),
		maxQuoteHoldSec: finiteNumber.positive(),
		sizeShares: finiteNumber.positive(),
		crossSlippageCents: finiteNumber.min(0).max(10),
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

export const MetarLockConfigSchema = z.union([
	MetarLockDailyHighConfigSchema,
	MetarDailyLowConfigSchema,
]);

export type MetarLockDailyHighConfig = MetarLockConfig & {
	readonly temperatureMode?: "daily_high" | undefined;
};

export type MetarLockAnyConfig = MetarLockDailyHighConfig | MetarDailyLowConfig;

const MetarLockObsSchema = z
	.object({
		obsAtMs: finiteNumber,
		tempC: finiteNumber,
		isSpeci: z.boolean(),
	})
	.strict();

const MetarLockBookTopSchema = z
	.object({
		bestBid: finiteNumber,
		bestAsk: finiteNumber,
		bidQueueAheadSh: finiteNumber.nonnegative().optional(),
	})
	.strict();

const MetarLockOpenOrderSchema = z
	.object({
		orderId: z.string().min(1),
		tokenId: z.string().min(1),
		side: z.enum(["BUY", "SELL"]),
		price: finiteNumber.positive(),
		shares: finiteNumber.positive(),
		placedAtMs: finiteNumber,
	})
	.strict();

export const MetarLockInputSchema = z
	.object({
		conditionId: z.string().min(1),
		eventId: z.string().min(1),
		eventSlug: z.string().min(1),
		bracketLabel: z.string().min(1),
		unit: z.enum(["C", "F"]),
		bracketMinInclusive: nullableFinite,
		bracketMaxInclusive: nullableFinite,
		yesTokenId: z.string().min(1),
		noTokenId: z.string().min(1),
		tickSize: nullableFinite,
		minOrderShares: nullableFinite,
		acceptingOrders: z.boolean(),
		pendingReview: z.boolean().nullable(),
		dayEndUtcMs: finiteNumber,
		stationIcao: z.string().regex(/^[A-Z]{4}$/),
		stationUtcOffsetMin: z.number().int().min(-720).max(840),
		alreadyEntered: z.boolean(),
		metarObs: z.array(MetarLockObsSchema).max(MAX_METAR_OBS_COUNT),
		nowMs: finiteNumber,
		bookObservedAtMs: nullableFinite,
		yesBookObservedAtMs: nullableFinite.optional(),
		noBookObservedAtMs: nullableFinite.optional(),
		contractKind: z.enum(["daily_high", "daily_low"]).optional(),
		metarReceiptAtMs: nullableFinite,
		yesBook: MetarLockBookTopSchema.nullable(),
		noBook: MetarLockBookTopSchema.nullable(),
		openOrders: z.array(MetarLockOpenOrderSchema),
	})
	.strict();

function compareOrderIds(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function metarLockDecision(
	input: MetarDailyLowInput,
	config: MetarLockAnyConfig,
): CanonicalAlgorithmDecision {
	if (config.temperatureMode === "daily_low") {
		const plan = planMetarDailyLowOrders({ input, config });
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
		const cancellations =
			plan.status === "blocked" &&
			plan.reason === "contract_mode_mismatch" &&
			plan.cancellations.length === 0 &&
			input.openOrders.length > 0
				? [...input.openOrders]
						.sort((a, b) => compareOrderIds(a.orderId, b.orderId))
						.map((order) => ({
							order_id: order.orderId,
							reason: "contract_mode_mismatch",
							condition_id: input.conditionId,
							token_id: order.tokenId,
						}))
				: plan.cancellations.map((c) => ({
						order_id: c.orderId,
						reason: c.reason,
						condition_id: input.conditionId,
						token_id: c.tokenId,
					}));
		return {
			status: plan.status,
			reason: plan.reason,
			orders,
			cancellations,
			diagnostics: plan.diagnostics,
		};
	}
	if (input.contractKind === "daily_low") {
		const sorted = [...input.openOrders].sort((a, b) =>
			compareOrderIds(a.orderId, b.orderId),
		);
		return {
			status: "blocked",
			reason: "contract_mode_mismatch",
			orders: [],
			cancellations: sorted.map((order) => ({
				order_id: order.orderId,
				reason: "contract_mode_mismatch",
				condition_id: input.conditionId,
				token_id: order.tokenId,
			})),
			diagnostics: {
				detail: "daily_low_contract_in_daily_high_mode",
				contractKind: input.contractKind,
				temperatureMode: "daily_high",
			},
		};
	}
	const plan = planMetarLockOrders({ input, config });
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
		cancellations: plan.cancellations.map((c) => ({
			order_id: c.orderId,
			reason: c.reason,
			condition_id: input.conditionId,
			token_id: c.tokenId,
		})),
		diagnostics: plan.diagnostics,
	};
}

export const metarLockDefinition: AlgorithmDefinition<
	MetarDailyLowInput,
	MetarLockAnyConfig
> = Object.freeze({
	algorithmId: METAR_LOCK_ALGORITHM_ID,
	codeVersion: METAR_LOCK_CODE_VERSION,
	inputContractVersion: METAR_LOCK_INPUT_CONTRACT,
	configSchemaVersion: METAR_LOCK_CONFIG_CONTRACT,
	nativeTrigger: "book_change",
	parseInput: schemaParser(
		MetarLockInputSchema as z.ZodType<MetarDailyLowInput>,
	),
	parseConfig: schemaParser(
		MetarLockConfigSchema as z.ZodType<MetarLockAnyConfig>,
	),
	decide: metarLockDecision,
	projectMarketTrace: (input: AlgorithmMarketTraceInput) =>
		projectMetarLockTrace(input, (raw) => {
			const parsed = MetarLockConfigSchema.safeParse(raw);
			return parsed.success ? (parsed.data as MetarLockAnyConfig) : null;
		}),
	splitInput: splitMetarDailyLowInput,
	joinInput(facts: unknown, runFacts: unknown) {
		return joinMetarDailyLowInput(
			facts as MetarDailyLowSplitFacts,
			runFacts as MetarDailyLowRunFacts,
		);
	},
	reasonClasses: METAR_LOCK_ALL_REASON_CLASSES,
});

export const metarLockPlugin: AlgorithmPlugin = Object.freeze({
	family: "metar-lock",
	control: METAR_LOCK_CONTROL,
	definitions: Object.freeze({
		"poly.metar-lock": metarLockDefinition as RegisteredAlgorithmDefinition,
	}),
});
