// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/metar-lock/planner/input-split`
 * Purpose: Losslessly splits a validated `MetarLockInput` into non-ticking
 *   hashed decision `facts` (18 fields including raw `metarObs[]`) and unhashed
 *   per-run observations (`runFacts`: 6–8 fields including `nowMs`, receipt
 *   timestamps, optional per-side book timestamps, books, and open orders).
 * Scope: Pure. Relative imports only. Zero I/O, zero clocks.
 * Invariants:
 *   - JOIN_INVERTS_SPLIT — `joinMetarLockInput(split.facts, split.runFacts)`
 *     deep-equals `input` for every validated input.
 *   - NO_TICKING_FACTS — `facts` holds zero per-run clocks or receipt times.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5073
 * @public
 */

import type { MetarLockInput } from "./plan";

export const METAR_LOCK_INPUT_CONTRACT = "metar-lock-input-contract" as const;

export interface MetarLockSplitFacts {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly unit: MetarLockInput["unit"];
	readonly bracketMinInclusive: number | null;
	readonly bracketMaxInclusive: number | null;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly acceptingOrders: boolean;
	readonly pendingReview: boolean | null;
	readonly dayEndUtcMs: number;
	readonly stationIcao: string;
	readonly stationUtcOffsetMin: number;
	readonly alreadyEntered: boolean;
	readonly metarObs: MetarLockInput["metarObs"];
}

export interface MetarLockRunFacts {
	readonly nowMs: number;
	readonly bookObservedAtMs: number | null;
	readonly yesBookObservedAtMs?: number | null | undefined;
	readonly noBookObservedAtMs?: number | null | undefined;
	readonly metarReceiptAtMs: number | null;
	readonly yesBook: MetarLockInput["yesBook"];
	readonly noBook: MetarLockInput["noBook"];
	readonly openOrders: MetarLockInput["openOrders"];
}

export function splitMetarLockInput(input: MetarLockInput): {
	facts: MetarLockSplitFacts;
	runFacts: MetarLockRunFacts;
} {
	return {
		facts: {
			conditionId: input.conditionId,
			eventId: input.eventId,
			eventSlug: input.eventSlug,
			bracketLabel: input.bracketLabel,
			unit: input.unit,
			bracketMinInclusive: input.bracketMinInclusive,
			bracketMaxInclusive: input.bracketMaxInclusive,
			yesTokenId: input.yesTokenId,
			noTokenId: input.noTokenId,
			tickSize: input.tickSize,
			minOrderShares: input.minOrderShares,
			acceptingOrders: input.acceptingOrders,
			pendingReview: input.pendingReview,
			dayEndUtcMs: input.dayEndUtcMs,
			stationIcao: input.stationIcao,
			stationUtcOffsetMin: input.stationUtcOffsetMin,
			alreadyEntered: input.alreadyEntered,
			metarObs: input.metarObs.map((obs) => ({
				obsAtMs: obs.obsAtMs,
				tempC: obs.tempC,
				isSpeci: obs.isSpeci,
			})),
		},
		runFacts: {
			nowMs: input.nowMs,
			bookObservedAtMs: input.bookObservedAtMs,
			...(input.yesBookObservedAtMs !== undefined
				? { yesBookObservedAtMs: input.yesBookObservedAtMs }
				: {}),
			...(input.noBookObservedAtMs !== undefined
				? { noBookObservedAtMs: input.noBookObservedAtMs }
				: {}),
			metarReceiptAtMs: input.metarReceiptAtMs,
			yesBook: input.yesBook,
			noBook: input.noBook,
			openOrders: input.openOrders.map((order) => ({ ...order })),
		},
	};
}

export function joinMetarLockInput(
	facts: MetarLockSplitFacts,
	runFacts: MetarLockRunFacts,
): MetarLockInput {
	return {
		conditionId: facts.conditionId,
		eventId: facts.eventId,
		eventSlug: facts.eventSlug,
		bracketLabel: facts.bracketLabel,
		unit: facts.unit,
		bracketMinInclusive: facts.bracketMinInclusive,
		bracketMaxInclusive: facts.bracketMaxInclusive,
		yesTokenId: facts.yesTokenId,
		noTokenId: facts.noTokenId,
		tickSize: facts.tickSize,
		minOrderShares: facts.minOrderShares,
		acceptingOrders: facts.acceptingOrders,
		pendingReview: facts.pendingReview,
		dayEndUtcMs: facts.dayEndUtcMs,
		stationIcao: facts.stationIcao,
		stationUtcOffsetMin: facts.stationUtcOffsetMin,
		alreadyEntered: facts.alreadyEntered,
		metarObs: facts.metarObs.map((obs) => ({
			obsAtMs: obs.obsAtMs,
			tempC: obs.tempC,
			isSpeci: obs.isSpeci,
		})),
		nowMs: runFacts.nowMs,
		bookObservedAtMs: runFacts.bookObservedAtMs,
		...(runFacts.yesBookObservedAtMs !== undefined
			? { yesBookObservedAtMs: runFacts.yesBookObservedAtMs }
			: {}),
		...(runFacts.noBookObservedAtMs !== undefined
			? { noBookObservedAtMs: runFacts.noBookObservedAtMs }
			: {}),
		metarReceiptAtMs: runFacts.metarReceiptAtMs,
		yesBook: runFacts.yesBook,
		noBook: runFacts.noBook,
		openOrders: runFacts.openOrders.map((order) => ({ ...order })),
	};
}
