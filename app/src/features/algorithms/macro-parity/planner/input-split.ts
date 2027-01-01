// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/macro-parity/planner/input-split`
 * Purpose: Losslessly splits a validated `MacroParityInput` into non-ticking
 *   hashed decision `facts` and unhashed per-run observations (`runFacts`).
 * Scope: Pure. Relative imports only. Zero I/O, zero clocks.
 * Invariants:
 *   - JOIN_INVERTS_SPLIT — `joinMacroParityInput(split.facts, split.runFacts)`
 *     deep-equals `input` for every validated input.
 *   - NO_TICKING_FACTS — `facts` holds zero per-run clocks, receipt times,
 *     live books, open orders, mutable dispute flags, fees, or guard capacity.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/poly-algorithm-contract,
 *   work/items/story.5078
 * @public
 */

import type {
	MacroParityBookTop,
	MacroParityFeeDescriptor,
	MacroParityInput,
	MacroParityOpenOrder,
	MacroParitySeriesTicker,
} from "./plan";
import type {
	MacroKalshiStrikeQuote,
	MacroSurvivalBracketSpec,
} from "./survival-pav";

export const MACRO_PARITY_INPUT_CONTRACT = "macro-parity-input/v1" as const;

export interface MacroParitySplitReferenceCurve {
	readonly seriesTicker: MacroParitySeriesTicker;
	readonly eventTicker: string;
	readonly strikes: readonly MacroKalshiStrikeQuote[];
}

export interface MacroParityReferenceCurveTimes {
	readonly observedAtMs: number | null;
	readonly receiptAtMs: number | null;
}

export interface MacroParitySplitFacts {
	readonly conditionId: string;
	readonly eventId: string;
	readonly eventSlug: string;
	readonly bracketLabel: string;
	readonly seriesTicker: MacroParitySeriesTicker;
	readonly bracket: MacroSurvivalBracketSpec;
	readonly yesTokenId: string;
	readonly noTokenId: string;
	readonly tickSize: number | null;
	readonly minOrderShares: number | null;
	readonly polyCloseUtcMs: number;
	readonly kalshiCloseUtcMs: number;
	readonly referenceCurve: MacroParitySplitReferenceCurve | null;
	readonly heldTokenId: string | null;
	readonly heldShares: number;
	readonly yesShares: number;
	readonly noShares: number;
}

export interface MacroParityRunFacts {
	readonly nowMs: number;
	readonly acceptingOrders: boolean;
	readonly umaDisputed: boolean | null;
	readonly pendingReview: boolean | null;
	readonly referenceCurve: MacroParityReferenceCurveTimes | null;
	readonly feeDescriptor: MacroParityFeeDescriptor | null;
	readonly yesBook: MacroParityBookTop | null;
	readonly noBook: MacroParityBookTop | null;
	readonly yesBookObservedAtMs: number | null;
	readonly noBookObservedAtMs: number | null;
	readonly openOrders: readonly MacroParityOpenOrder[];
	readonly firstEntryFilledAtMs: number | null;
	readonly slotCapacityUsd: number | null;
}

function cloneBookTop(
	book: MacroParityBookTop | null,
): MacroParityBookTop | null {
	if (book === null) return null;
	return { ...book };
}

export function splitMacroParityInput(input: MacroParityInput): {
	facts: MacroParitySplitFacts;
	runFacts: MacroParityRunFacts;
} {
	return {
		facts: {
			conditionId: input.conditionId,
			eventId: input.eventId,
			eventSlug: input.eventSlug,
			bracketLabel: input.bracketLabel,
			seriesTicker: input.seriesTicker,
			bracket: {
				op: input.bracket.op,
				lo10: input.bracket.lo10,
				hi10: input.bracket.hi10,
				...(input.bracket.unit !== undefined
					? { unit: input.bracket.unit }
					: {}),
			},
			yesTokenId: input.yesTokenId,
			noTokenId: input.noTokenId,
			tickSize: input.tickSize,
			minOrderShares: input.minOrderShares,
			polyCloseUtcMs: input.polyCloseUtcMs,
			kalshiCloseUtcMs: input.kalshiCloseUtcMs,
			referenceCurve:
				input.referenceCurve === null
					? null
					: {
							seriesTicker: input.referenceCurve.seriesTicker,
							eventTicker: input.referenceCurve.eventTicker,
							strikes: input.referenceCurve.strikes.map((strike) => ({
								k10: strike.k10,
								yesBid: strike.yesBid,
								yesAsk: strike.yesAsk,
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
			referenceCurve:
				input.referenceCurve === null
					? null
					: {
							observedAtMs: input.referenceCurve.observedAtMs,
							receiptAtMs: input.referenceCurve.receiptAtMs,
						},
			feeDescriptor:
				input.feeDescriptor === null ? null : { ...input.feeDescriptor },
			yesBook: cloneBookTop(input.yesBook),
			noBook: cloneBookTop(input.noBook),
			yesBookObservedAtMs: input.yesBookObservedAtMs,
			noBookObservedAtMs: input.noBookObservedAtMs,
			openOrders: input.openOrders.map((order) => ({ ...order })),
			firstEntryFilledAtMs: input.firstEntryFilledAtMs,
			slotCapacityUsd: input.slotCapacityUsd,
		},
	};
}

export function joinMacroParityInput(
	facts: MacroParitySplitFacts,
	runFacts: MacroParityRunFacts,
): MacroParityInput {
	return {
		conditionId: facts.conditionId,
		eventId: facts.eventId,
		eventSlug: facts.eventSlug,
		bracketLabel: facts.bracketLabel,
		seriesTicker: facts.seriesTicker,
		bracket: {
			op: facts.bracket.op,
			lo10: facts.bracket.lo10,
			hi10: facts.bracket.hi10,
			...(facts.bracket.unit !== undefined ? { unit: facts.bracket.unit } : {}),
		},
		yesTokenId: facts.yesTokenId,
		noTokenId: facts.noTokenId,
		tickSize: facts.tickSize,
		minOrderShares: facts.minOrderShares,
		polyCloseUtcMs: facts.polyCloseUtcMs,
		kalshiCloseUtcMs: facts.kalshiCloseUtcMs,
		referenceCurve:
			facts.referenceCurve === null
				? null
				: {
						seriesTicker: facts.referenceCurve.seriesTicker,
						eventTicker: facts.referenceCurve.eventTicker,
						strikes: facts.referenceCurve.strikes.map((strike) => ({
							k10: strike.k10,
							yesBid: strike.yesBid,
							yesAsk: strike.yesAsk,
						})),
						observedAtMs: runFacts.referenceCurve?.observedAtMs ?? null,
						receiptAtMs: runFacts.referenceCurve?.receiptAtMs ?? null,
					},
		feeDescriptor:
			runFacts.feeDescriptor === null ? null : { ...runFacts.feeDescriptor },
		heldTokenId: facts.heldTokenId,
		heldShares: facts.heldShares,
		yesShares: facts.yesShares,
		noShares: facts.noShares,
		nowMs: runFacts.nowMs,
		acceptingOrders: runFacts.acceptingOrders,
		umaDisputed: runFacts.umaDisputed,
		pendingReview: runFacts.pendingReview,
		yesBook: cloneBookTop(runFacts.yesBook),
		noBook: cloneBookTop(runFacts.noBook),
		yesBookObservedAtMs: runFacts.yesBookObservedAtMs,
		noBookObservedAtMs: runFacts.noBookObservedAtMs,
		openOrders: runFacts.openOrders.map((order) => ({ ...order })),
		firstEntryFilledAtMs: runFacts.firstEntryFilledAtMs,
		slotCapacityUsd: runFacts.slotCapacityUsd,
	};
}
