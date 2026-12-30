// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/post-trough-schema`
 * Purpose: Pure strict Zod schemas and lossless `split`/`join` wrapper for the
 *   isolated `daily_low` airport-METAR post-trough planner (`story.5076`).
 *   Lives outside `definition.ts` and `planner/` during Slice 1 to avoid
 *   overlapping PR #1020 and keep `METAR_LOCK_PLANNER_DIGEST` byte-identical.
 * Scope: Pure Zod validation and split/join adapter only. Zero I/O, zero clocks.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   https://poly.cognidao.org/knowledge/contributions/contrib-poly-flock-leader-conductor-34c245cc,
 *   work/items/story.5076
 * @public
 */

import { z } from "zod";
import {
	joinMetarLockInput,
	type MetarLockRunFacts,
	type MetarLockSplitFacts,
	splitMetarLockInput,
} from "./planner/input-split";
import { HARD_UPPER_TAIL_BAN_PRICE, MAX_METAR_OBS_COUNT } from "./planner/plan";
import type {
	MetarDailyLowConfig,
	MetarDailyLowInput,
	MetarTemperatureMode,
} from "./post-trough";

const finiteNumber = z.number().finite();
const nullableFinite = finiteNumber.nullable();

export const MetarDailyLowConfigSchema = z
	.object({
		temperatureMode: z.literal("daily_low"),
		executionMode: z.literal("maker_only"),
		enableLowEliminatedNo: z.boolean(),
		enableLowPostTroughBelowNo: z.boolean(),
		enableLowPostTroughWinnerYes: z.boolean(),
		postTroughMinLocalHour: finiteNumber.min(0).max(23),
		postTroughMinHoursSinceLow: finiteNumber.min(0).max(12),
		postTroughMinRiseC: finiteNumber.positive(),
		postTroughMinRiseF: finiteNumber.positive(),
		postTroughBelowMargin: z.number().int().min(1),
		minEntryPrice: finiteNumber.min(0.5).max(0.95),
		maxEntryPrice: finiteNumber.gt(0.5).lt(HARD_UPPER_TAIL_BAN_PRICE),
		maxLockAgeSec: finiteNumber.positive(),
		maxQuoteHoldSec: finiteNumber.positive(),
		sizeShares: finiteNumber.positive(),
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

const MetarDailyLowObsSchema = z
	.object({
		obsAtMs: finiteNumber,
		tempC: finiteNumber,
		isSpeci: z.boolean(),
	})
	.strict();

const MetarDailyLowBookTopSchema = z
	.object({
		bestBid: finiteNumber,
		bestAsk: finiteNumber,
		bidQueueAheadSh: finiteNumber.nonnegative().optional(),
	})
	.strict();

const MetarDailyLowOpenOrderSchema = z
	.object({
		orderId: z.string().min(1),
		tokenId: z.string().min(1),
		side: z.enum(["BUY", "SELL"]),
		price: finiteNumber.positive(),
		shares: finiteNumber.positive(),
		placedAtMs: finiteNumber,
	})
	.strict();

export const MetarDailyLowInputSchema = z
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
		metarObs: z.array(MetarDailyLowObsSchema).max(MAX_METAR_OBS_COUNT),
		nowMs: finiteNumber,
		bookObservedAtMs: nullableFinite,
		metarReceiptAtMs: nullableFinite,
		yesBook: MetarDailyLowBookTopSchema.nullable(),
		noBook: MetarDailyLowBookTopSchema.nullable(),
		openOrders: z.array(MetarDailyLowOpenOrderSchema),
		contractKind: z.enum(["daily_high", "daily_low"]).optional(),
		yesBookObservedAtMs: nullableFinite.optional(),
		noBookObservedAtMs: nullableFinite.optional(),
	})
	.strict();

export interface MetarDailyLowSplitFacts extends MetarLockSplitFacts {
	readonly contractKind?: MetarTemperatureMode | undefined;
}

export interface MetarDailyLowRunFacts extends MetarLockRunFacts {
	readonly yesBookObservedAtMs?: number | null | undefined;
	readonly noBookObservedAtMs?: number | null | undefined;
}

/**
 * Lossless split wrapper preserving byte-identical legacy `facts` and
 * `runFacts` shapes when optional `daily_low` fields are omitted (`ABSENT_IS_OLD`).
 */
export function splitMetarDailyLowInput(input: MetarDailyLowInput): {
	facts: MetarDailyLowSplitFacts;
	runFacts: MetarDailyLowRunFacts;
} {
	const base = splitMetarLockInput(input);
	const facts: MetarDailyLowSplitFacts =
		input.contractKind !== undefined
			? { ...base.facts, contractKind: input.contractKind }
			: base.facts;
	const runFacts: MetarDailyLowRunFacts =
		input.yesBookObservedAtMs !== undefined ||
		input.noBookObservedAtMs !== undefined
			? {
					...base.runFacts,
					...(input.yesBookObservedAtMs !== undefined
						? { yesBookObservedAtMs: input.yesBookObservedAtMs }
						: {}),
					...(input.noBookObservedAtMs !== undefined
						? { noBookObservedAtMs: input.noBookObservedAtMs }
						: {}),
				}
			: base.runFacts;
	return { facts, runFacts };
}

export function joinMetarDailyLowInput(
	facts: MetarDailyLowSplitFacts,
	runFacts: MetarDailyLowRunFacts,
): MetarDailyLowInput {
	return {
		...joinMetarLockInput(facts, runFacts),
		...(facts.contractKind !== undefined
			? { contractKind: facts.contractKind }
			: {}),
		...(runFacts.yesBookObservedAtMs !== undefined
			? { yesBookObservedAtMs: runFacts.yesBookObservedAtMs }
			: {}),
		...(runFacts.noBookObservedAtMs !== undefined
			? { noBookObservedAtMs: runFacts.noBookObservedAtMs }
			: {}),
	};
}

export type ValidatedMetarDailyLowConfig = z.infer<
	typeof MetarDailyLowConfigSchema
> &
	MetarDailyLowConfig;
