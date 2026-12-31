// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/weather-parity/planner/input-split`
 * Purpose: Losslessly splits a validated `WeatherParityInput` into non-ticking
 *   hashed decision `facts` and unhashed per-run observations (`runFacts`).
 * Scope: Pure. Relative imports only. Zero I/O, zero clocks.
 * Invariants:
 *   - JOIN_INVERTS_SPLIT — `joinWeatherParityInput(split.facts, split.runFacts)`
 *     deep-equals `input` for every validated input.
 *   - NO_TICKING_FACTS — `facts` holds zero per-run clocks, receipt times,
 *     live books, open orders, mutable dispute flags, or guard capacity.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5077
 * @public
 */

import type { WeatherParityLadderBracket } from "./cdf-shift";
import type {
	WeatherParityBookTop,
	WeatherParityInput,
	WeatherParityOpenOrder,
	WeatherParityTemperatureMode,
} from "./plan";

export const WEATHER_PARITY_INPUT_CONTRACT =
	"weather-parity-input-contract" as const;

export interface WeatherParitySplitReferenceLadder {
	readonly stationIcao: string;
	readonly temperatureMode: WeatherParityTemperatureMode;
	readonly localDateIso: string;
	readonly unit: "F";
	readonly brackets: readonly WeatherParityLadderBracket[];
}

export interface WeatherParityReferenceLadderTimes {
	readonly observedAtMs: number | null;
	readonly receiptAtMs: number | null;
}

export interface WeatherParitySplitFacts {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly stationIcao: string;
	readonly temperatureMode: WeatherParityTemperatureMode;
	readonly unit: "F";
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly preLockEndUtcMs: number;
	readonly referenceLadder: WeatherParitySplitReferenceLadder | null;
	readonly heldTokenId: string | null;
	readonly heldShares: number;
	readonly yesShares: number;
	readonly noShares: number;
}

export interface WeatherParityRunFacts {
	readonly nowMs: number;
	readonly acceptingOrders: boolean;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly referenceLadder: WeatherParityReferenceLadderTimes | null;
	readonly yesBook: WeatherParityBookTop | null;
	readonly noBook: WeatherParityBookTop | null;
	readonly yesBookObservedAtMs: number | null;
	readonly noBookObservedAtMs: number | null;
	readonly openOrders: readonly WeatherParityOpenOrder[];
	readonly firstEntryFilledAtMs: number | null;
	readonly slotCapacityUsd: number | null;
}

export function splitWeatherParityInput(input: WeatherParityInput): {
	facts: WeatherParitySplitFacts;
	runFacts: WeatherParityRunFacts;
} {
	return {
		facts: {
			conditionId: input.conditionId,
			eventId: input.eventId,
			eventSlug: input.eventSlug,
			bracketLabel: input.bracketLabel,
			stationIcao: input.stationIcao,
			temperatureMode: input.temperatureMode,
			unit: input.unit,
			bracketMinInclusive: input.bracketMinInclusive,
			bracketMaxInclusive: input.bracketMaxInclusive,
			yesTokenId: input.yesTokenId,
			noTokenId: input.noTokenId,
			tickSize: input.tickSize,
			minOrderShares: input.minOrderShares,
			dayStartUtcMs: input.dayStartUtcMs,
			dayEndUtcMs: input.dayEndUtcMs,
			preLockEndUtcMs: input.preLockEndUtcMs,
			referenceLadder:
				input.referenceLadder === null
					? null
					: {
							stationIcao: input.referenceLadder.stationIcao,
							temperatureMode: input.referenceLadder.temperatureMode,
							localDateIso: input.referenceLadder.localDateIso,
							unit: input.referenceLadder.unit,
							brackets: input.referenceLadder.brackets.map((bracket) => ({
								lo: bracket.lo,
								hi: bracket.hi,
								mid: bracket.mid,
								halfSpread: bracket.halfSpread,
							})),
						},
			heldTokenId: input.heldTokenId,
			heldShares: input.heldShares,
			yesShares: input.yesShares,
			noShares: input.noShares,
		},
		runFacts: {
			nowMs: input.nowMs,
			acceptingOrders: input.acceptingOrders,
			umaDisputed: input.umaDisputed,
			pendingReview: input.pendingReview,
			referenceLadder:
				input.referenceLadder === null
					? null
					: {
							observedAtMs: input.referenceLadder.observedAtMs,
							receiptAtMs: input.referenceLadder.receiptAtMs,
						},
			yesBook: input.yesBook === null ? null : { ...input.yesBook },
			noBook: input.noBook === null ? null : { ...input.noBook },
			yesBookObservedAtMs: input.yesBookObservedAtMs,
			noBookObservedAtMs: input.noBookObservedAtMs,
			openOrders: input.openOrders.map((order) => ({ ...order })),
			firstEntryFilledAtMs: input.firstEntryFilledAtMs,
			slotCapacityUsd: input.slotCapacityUsd,
		},
	};
}

export function joinWeatherParityInput(
	facts: WeatherParitySplitFacts,
	runFacts: WeatherParityRunFacts,
): WeatherParityInput {
	return {
		conditionId: facts.conditionId,
		eventId: facts.eventId,
		eventSlug: facts.eventSlug,
		bracketLabel: facts.bracketLabel,
		stationIcao: facts.stationIcao,
		temperatureMode: facts.temperatureMode,
		unit: facts.unit,
		bracketMinInclusive: facts.bracketMinInclusive,
		bracketMaxInclusive: facts.bracketMaxInclusive,
		yesTokenId: facts.yesTokenId,
		noTokenId: facts.noTokenId,
		tickSize: facts.tickSize,
		minOrderShares: facts.minOrderShares,
		dayStartUtcMs: facts.dayStartUtcMs,
		dayEndUtcMs: facts.dayEndUtcMs,
		preLockEndUtcMs: facts.preLockEndUtcMs,
		referenceLadder:
			facts.referenceLadder === null
				? null
				: {
						stationIcao: facts.referenceLadder.stationIcao,
						temperatureMode: facts.referenceLadder.temperatureMode,
						localDateIso: facts.referenceLadder.localDateIso,
						unit: facts.referenceLadder.unit,
						brackets: facts.referenceLadder.brackets.map((bracket) => ({
							lo: bracket.lo,
							hi: bracket.hi,
							mid: bracket.mid,
							halfSpread: bracket.halfSpread,
						})),
						observedAtMs: runFacts.referenceLadder?.observedAtMs ?? null,
						receiptAtMs: runFacts.referenceLadder?.receiptAtMs ?? null,
					},
		heldTokenId: facts.heldTokenId,
		heldShares: facts.heldShares,
		yesShares: facts.yesShares,
		noShares: facts.noShares,
		nowMs: runFacts.nowMs,
		acceptingOrders: runFacts.acceptingOrders,
		umaDisputed: runFacts.umaDisputed,
		pendingReview: runFacts.pendingReview,
		yesBook: runFacts.yesBook === null ? null : { ...runFacts.yesBook },
		noBook: runFacts.noBook === null ? null : { ...runFacts.noBook },
		yesBookObservedAtMs: runFacts.yesBookObservedAtMs,
		noBookObservedAtMs: runFacts.noBookObservedAtMs,
		openOrders: runFacts.openOrders.map((order) => ({ ...order })),
		firstEntryFilledAtMs: runFacts.firstEntryFilledAtMs,
		slotCapacityUsd: runFacts.slotCapacityUsd,
	};
}
