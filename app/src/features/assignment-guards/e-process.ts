// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/assignment-guards/e-process`
 * Purpose: Opt-in P5 anytime-valid sequential mixture betting e-process kill
 *   switch (`task.1791071403`). Tests H0: E[Z_e] >= rMin over settled
 *   event-level normalized returns Z_e in [-1, 1] using a fixed-grid convex
 *   mixture of nonnegative supermartingales (Ville's inequality, Ramdas et al.
 *   2023 arXiv:2210.01948; [0, 1] bounded-mean betting formulation,
 *   Waudby-Smith & Ramdas 2024 arXiv:2010.09686).
 * Scope: Pure math only. Zero I/O, zero clocks, zero algorithm imports.
 * Invariants:
 *   - ORDER_INVARIANT — fixed lambda grid + canonical eventKey sort + log-sum-exp
 *     make the e-value identical across row permutations and process restarts.
 *   - PREDICTABLE_SCALE — denominator is max(eventCostUsd, eventMaxPayoutUsd),
 *     strictly pre-resolution measurable (never payoutUsd).
 *   - SINGLE_WINNER_FINAL — requires closed mark with strictly one outcome = 1
 *     and all others = 0 (rejects [1, 1] multi-winner and [0, 0] void marks).
 *   - EVENT_INDEPENDENCE — correlated markets sharing eventId/eventSlug count
 *     once; any incomplete or invalid condition invalidates the whole event.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/algorithm-assignment-allocation-gate,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist,
 *   https://poly.cognidao.org/work/items/task.1791071403
 * @public
 */

import type { AlgorithmExposureRow } from "@/features/trading";
import type { AssignmentMarketMark } from "./limits";

/** Opt-in sequential e-process policy configuration (`risk.eProcess`). */
export interface AssignmentEProcessConfig {
	/** Anytime-valid false-halt budget in (0, 0.25]; threshold is 1 / alpha. */
	readonly alpha: number;
	/**
	 * Null floor H0: E[Z_e] >= rMin in [-0.5, 0.5], in units of equal-weighted
	 * settled event return on max(eventCostUsd, eventMaxPayoutUsd).
	 */
	readonly rMin: number;
	/** Minimum settled events before a trigger may fire (default 1). */
	readonly minSettledMarkets?: number | undefined;
}

/** One evaluation of the sequential mixture betting e-process. */
export interface AssignmentEProcessReading {
	readonly eValue: number;
	readonly threshold: number;
	readonly settledMarkets: number;
	readonly meanNormalizedReturn: number | null;
	readonly triggered: boolean;
}

/** One settled event's normalized return in [-1, 1]. */
export interface SettledEventReturn {
	readonly eventKey: string;
	readonly costUsd: number;
	readonly payoutUsd: number;
	readonly maxPayoutUsd: number;
	readonly scaleUsd: number;
	readonly normalizedReturn: number;
}

/** Fixed betting fractions guaranteeing wealth factors strictly in [0.55, 2.35]. */
export const E_PROCESS_BET_FRACTIONS = [0.1, 0.25, 0.5, 0.75, 0.9] as const;

const FLOAT_ROUND_EPS = 1e-12;
const MAX_EXP_ARG = 709;

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeConditionId(marketId: string): string {
	return marketId.replace(/^prediction-market:polymarket:/, "").toLowerCase();
}

/**
 * Pure: stricter than `isFinalMark` for e-process inclusion. Accepts only a
 * closed mark with aligned tokens where every outcome price is 0 or 1 and
 * strictly one outcome equals 1 (rejects [1, 1] and [0, 0] corrupt/void marks).
 */
export function isSingleWinnerFinalMark(mark: AssignmentMarketMark): boolean {
	return (
		mark.closed === true &&
		mark.tokens !== null &&
		mark.outcomePrices !== null &&
		mark.outcomePrices.length > 0 &&
		mark.outcomePrices.length === mark.tokens.length &&
		mark.outcomePrices.every((price) => price === 0 || price === 1) &&
		mark.outcomePrices.filter((price) => price === 1).length === 1
	);
}

interface ConditionAccumulator {
	valid: boolean;
	costUsd: number;
	sharesByToken: Map<string, number>;
}

/**
 * Pure: aggregate pre-merge own exposure rows into settled event-level
 * normalized returns Z_e = (eventPayoutUsd - eventCostUsd) /
 * max(eventCostUsd, eventMaxPayoutUsd), sorted canonically by `eventKey`.
 */
export function computeSettledEventReturns(
	rows: readonly AlgorithmExposureRow[],
	marks: readonly AssignmentMarketMark[],
): SettledEventReturn[] {
	const markByCond = new Map<string, AssignmentMarketMark>();
	for (const mark of marks) {
		markByCond.set(mark.conditionId.toLowerCase(), mark);
	}

	const conds = new Map<string, ConditionAccumulator>();
	for (const row of rows) {
		const condId = normalizeConditionId(row.market_id);
		let acc = conds.get(condId);
		if (!acc) {
			acc = { valid: true, costUsd: 0, sharesByToken: new Map() };
			conds.set(condId, acc);
		}
		if (
			row.token_id === null ||
			!Number.isFinite(row.executed_shares) ||
			!Number.isFinite(row.executed_usdc) ||
			row.executed_shares < 0 ||
			row.executed_usdc < 0
		) {
			acc.valid = false;
			continue;
		}
		acc.costUsd += row.executed_usdc;
		acc.sharesByToken.set(
			row.token_id,
			(acc.sharesByToken.get(row.token_id) ?? 0) + row.executed_shares,
		);
	}

	const events = new Map<
		string,
		{
			complete: boolean;
			costUsd: number;
			payoutUsd: number;
			maxPayoutUsd: number;
		}
	>();
	for (const [condId, acc] of conds) {
		const mark = markByCond.get(condId);
		const eventKey =
			mark?.eventId?.trim().toLowerCase() ||
			mark?.eventSlug?.trim().toLowerCase() ||
			condId;
		let event = events.get(eventKey);
		if (!event) {
			event = { complete: true, costUsd: 0, payoutUsd: 0, maxPayoutUsd: 0 };
			events.set(eventKey, event);
		}
		if (!acc.valid || !mark || !isSingleWinnerFinalMark(mark)) {
			event.complete = false;
			continue;
		}
		const priceByToken = new Map<string, number>();
		const tokens = mark.tokens as readonly { tokenId: string }[];
		const prices = mark.outcomePrices as readonly number[];
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			const price = prices[i];
			if (token !== undefined && price !== undefined) {
				priceByToken.set(token.tokenId, price);
			}
		}
		let condPayout = 0;
		let condMaxTokenShares = 0;
		for (const [tokenId, shares] of acc.sharesByToken) {
			const price = priceByToken.get(tokenId);
			if (price === undefined) {
				event.complete = false;
				break;
			}
			condPayout += shares * price;
			if (shares > condMaxTokenShares) condMaxTokenShares = shares;
		}
		if (!event.complete) continue;
		event.costUsd += acc.costUsd;
		event.payoutUsd += condPayout;
		event.maxPayoutUsd += condMaxTokenShares;
	}

	const out: SettledEventReturn[] = [];
	const sortedKeys = [...events.keys()].sort(compareStrings);
	for (const eventKey of sortedKeys) {
		const event = events.get(eventKey);
		if (!event || !event.complete || !(event.costUsd > 0)) continue;
		const scaleUsd = Math.max(event.costUsd, event.maxPayoutUsd);
		if (!Number.isFinite(scaleUsd) || !(scaleUsd > 0)) continue;
		const rawReturn = (event.payoutUsd - event.costUsd) / scaleUsd;
		if (!Number.isFinite(rawReturn)) continue;
		if (rawReturn < -1 - FLOAT_ROUND_EPS || rawReturn > 1 + FLOAT_ROUND_EPS) {
			continue;
		}
		const normalizedReturn = Math.max(-1, Math.min(1, rawReturn));
		out.push({
			eventKey,
			costUsd: event.costUsd,
			payoutUsd: event.payoutUsd,
			maxPayoutUsd: event.maxPayoutUsd,
			scaleUsd,
			normalizedReturn,
		});
	}
	return out;
}

/**
 * Pure: evaluate the fixed-grid mixture betting e-process in log-space.
 * Returns `eValue` capped at `exp(709)` for JSON safety while checking
 * `triggered` against exact `logMixture >= log(threshold) - 1e-12`.
 */
export function evaluateSequentialEProcess(
	returns: readonly SettledEventReturn[],
	config: AssignmentEProcessConfig,
): AssignmentEProcessReading {
	const threshold = 1 / config.alpha;
	const minSettled = Math.max(1, Math.floor(config.minSettledMarkets ?? 1));
	if (returns.length === 0) {
		return {
			eValue: 1,
			threshold,
			settledMarkets: 0,
			meanNormalizedReturn: null,
			triggered: false,
		};
	}

	const mu0 = (1 - config.rMin) / 2;
	const maxLambda = 0.5 / mu0;
	const logWeights: number[] = [];
	for (const frac of E_PROCESS_BET_FRACTIONS) {
		const lambda = frac * maxLambda;
		let logW = 0;
		for (const item of returns) {
			const u = (1 - item.normalizedReturn) / 2;
			const factor = 1 + lambda * (u - mu0);
			logW += Math.log(factor);
		}
		logWeights.push(logW);
	}

	const maxLog = Math.max(...logWeights);
	let sumExp = 0;
	for (const logW of logWeights) {
		sumExp += Math.exp(logW - maxLog);
	}
	const logMixture = maxLog + Math.log(sumExp / logWeights.length);
	const eValue = Math.exp(Math.min(logMixture, MAX_EXP_ARG));
	const meanNormalizedReturn =
		returns.reduce((acc, item) => acc + item.normalizedReturn, 0) /
		returns.length;
	const triggered =
		returns.length >= minSettled &&
		logMixture >= Math.log(threshold) - FLOAT_ROUND_EPS;

	return {
		eValue,
		threshold,
		settledMarkets: returns.length,
		meanNormalizedReturn,
		triggered,
	};
}
