// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/planner/light-leg-take`
 * Purpose: The light-leg take rule (task.1791071183): when a market's
 *   unmatched shares exceed `config.takerHedgeBandShares`, plan one taker BUY
 *   of the light leg, at its best ask, down to the band.
 * Scope: Pure. Facts and config in, zero or one take out. No I/O.
 * Invariants:
 *   - ABSENT_IS_OLD — no `takerHedgeBandShares` means no take (v1.0.0).
 *   - NEVER_OPEN — a take buys only the light leg, at most `unmatched − band`
 *     shares, so it never opens a position or grows the heavy side.
 *   - ONE_TAKE_IN_FLIGHT — no take while `account.takeUnresolved` is true.
 *   - FACTS_GATED — no take on a blocked plan, before the game, after it, or
 *     beside another algorithm's exposure.
 *   - FILLABLE_SIZE — shares never exceed the light ask's visible size, and
 *     meet the order minimums, or there is no take.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/maker-light-leg-take,
 *   https://poly.cognidao.org/work/items/task.1791071183
 * @public
 */

import type {
	MarketMakerConfig,
	MarketMakerInput,
	MarketMakerPlan,
	MarketMakerReason,
	MarketMakerTake,
} from "./plan";

const EPS = 1e-9;

/** Pause after a take that ended without a fill (same span as the filled-leg pause). */
export const TAKE_RETRY_PAUSE_MS = 30_000;

/**
 * Plan reasons after which no take may be planned. The first three are the
 * facts gate. A velocity or post-score pause means the ask may be stale
 * mid-jump; extreme odds mean little variance is left to hedge; a slow cancel
 * path means the venue path is unhealthy.
 */
const NO_TAKE_REASONS: ReadonlySet<MarketMakerReason> = new Set([
	"game_over",
	"pre_game",
	"other_algorithm_position",
	"price_velocity_pause",
	"extreme_odds",
	"latency_too_slow",
	"post_score_pause",
	"depth_collapse_pause",
]);

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * The light-leg take for one market, or none. `plan` is the quote plan
 * for the same input and config: a blocked plan or a facts-gate refusal means
 * the facts the take needs are missing, stale or forbid trading.
 */
export function planLightLegTake(
	input: MarketMakerInput,
	config: MarketMakerConfig,
	plan: MarketMakerPlan,
): readonly MarketMakerTake[] {
	const band = config.takerHedgeBandShares;
	if (band === undefined || !finiteNonNegative(band)) return [];
	if (config.engineVersion !== "v1") return [];
	if (plan.status === "blocked" || NO_TAKE_REASONS.has(plan.reason)) return [];
	const account = input.account;
	if (account === null || account.takeUnresolved === true) return [];
	// TAKE_RETRY_PAUSE — after a take that ended without a fill, wait as long
	// as the filled-leg pause before trying again, so a dry ask cannot turn
	// every frame into cancel-all plus a failed take.
	const lastNoFill = account.lastTakeNoFillAtMs;
	if (
		lastNoFill !== undefined &&
		input.nowMs - lastNoFill < TAKE_RETRY_PAUSE_MS
	) {
		return [];
	}
	const [tokenA, tokenB] = input.tokens;
	if (!tokenA || !tokenB) return [];

	const held = (tokenId: string) =>
		account.holdings
			.filter((holding) => holding.tokenId === tokenId)
			.reduce((sum, holding) => sum + holding.shares, 0);
	const heldCostUsdc = account.holdings
		.filter(
			(holding) =>
				holding.tokenId === tokenA.tokenId ||
				holding.tokenId === tokenB.tokenId,
		)
		.reduce((sum, holding) => sum + holding.costUsdc, 0);
	const sharesA = held(tokenA.tokenId);
	const sharesB = held(tokenB.tokenId);
	const unmatched = Math.abs(sharesA - sharesB);
	if (!(unmatched > band + EPS)) return [];

	const light = sharesA < sharesB ? tokenA : tokenB;
	const book = light.book;
	const meta = light.metadata;
	if (book === null || meta === null) return [];
	const { bestBid, bestAsk, bestAskShares } = book;
	if (
		bestBid === null ||
		bestAsk === null ||
		bestAskShares === null ||
		!(bestAskShares > 0) ||
		!(bestAsk > bestBid) ||
		!(bestAsk < 1)
	) {
		return [];
	}
	if ((bestAsk - bestBid) * 100 > config.maxSpreadCents + EPS) return [];

	const shares = Math.floor(Math.min(unmatched - band, bestAskShares) + EPS);
	if (shares < meta.minOrderShares - EPS) return [];
	if (
		meta.minOrderUsdc !== null &&
		shares * bestAsk < meta.minOrderUsdc - EPS
	) {
		return [];
	}
	// HEDGE_CAP — like a hedging bid (maker-inventory-caps), a take may lift
	// held cost to at most 2 × marketCapUsd.
	if (heldCostUsdc + shares * bestAsk > 2 * config.marketCapUsd + EPS) {
		return [];
	}
	return [
		{
			tokenId: light.tokenId,
			outcome: light.outcome,
			limitPrice: bestAsk,
			shares,
			sizeUsdc: Math.round(bestAsk * shares * 1e6) / 1e6,
			unmatchedBefore: unmatched,
		},
	];
}
