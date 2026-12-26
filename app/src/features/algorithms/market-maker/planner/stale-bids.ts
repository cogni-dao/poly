// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker/stale-bids`
 * Purpose: Pure eager-cancel check (engine version 1 rule 6, task.1791071082):
 *   name every owned bid that the latest book has made stale, so the quote
 *   session cancels it at once instead of after the queued evaluation.
 * Scope: Pure. No DB, network, clock, env or logging. Same directory as the
 *   planner, so the planner digest covers it.
 * Invariants:
 *   - STALE_IS_FAIR_WITHIN_OFFSET — under `v1`, a bid is stale when
 *     `effectiveFair - o.limitPrice < minV1FairOffsetTicks(scale) / scale - EPS || bestAsk <= o.limitPrice`,
 *     where `effectiveFair = min(smoothedFair, latestMid)` per leg
 *     (`asymmetricCancelFairTicks`) and `minV1FairOffsetTicks` enforces at
 *     least a `1c` offset on `scale=100` and `scale=1000`. Under `v0`, a bid is
 *     stale when `legBidTicks` on the current book is below `o.limitPrice` or
 *     `bestAsk <= o.limitPrice`; under `v2`, `pricePairBids` applies
 *     (`v2LegBidTicks` + inventory-aware light-leg hedge step-up and cap).
 *   - SAME_RULE_NO_CHURN — a bid placed by `planTwoSidedQuotes` on this book is
 *     never flagged stale on placement.
 *   - UNKNOWN_IS_NOT_STALE — a missing, stale (over 5 s), one-sided, crossed
 *     or off-grid book, unknown tick, or both spreads too wide names nothing;
 *     the queued evaluation then blocks or refuses and withdraws every owned
 *     order (FAIL_SAFE). This check only ever adds cancels, never quotes.
 *   - SAME_INPUT_SAME_OUTPUT — integer ticks, output sorted by order id.
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine
 *   (§Rule version 1, rule 6), https://poly.cognidao.org/knowledge/poly-algorithm-contract
 * @public
 */

import {
	ageIsFresh,
	asymmetricCancelFairTicks,
	isOpenLateGame,
	isV1BidStale,
	legBidTicks,
	MARKET_MAKER_STALE_AFTER_MS,
	type MarketMakerCancel,
	type MarketMakerConfig,
	type MarketMakerInput,
	pricePairBids,
	smoothedFairTicks,
	type TickTop,
	tickScale,
	toTicks,
} from "./plan";

/** Version of this check; stamped on the eager decision row. */
export const MARKET_MAKER_STALE_CHECK_VERSION = "market-maker/stale-bids-v1";

/**
 * Owned bids the latest book made stale, as cancel directives with reason
 * `stale_bid`. Reads `nowMs`, both tokens' book and metadata, and `ownOrders`;
 * under `v2`, `account` (when supplied), `game` (when supplied),
 * `minFairPrice`/`maxFairPrice`, and the opt-in open guards
 * (`maxOpenTopBidSum`/`minOpenBidDepthUsd`/`maxOpenElapsedMinutes`) drive
 * inventory-aware light-leg hedge step-up, `maxHedgePairSum` capping, and
 * hedge-only parity so `SAME_RULE_NO_CHURN` holds.
 */
export function staleOwnedBids(
	input: Pick<MarketMakerInput, "nowMs" | "tokens" | "ownOrders"> &
		Partial<Pick<MarketMakerInput, "account" | "game">>,
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents"> &
		Partial<
			Pick<
				MarketMakerConfig,
				| "engineVersion"
				| "minHalfSpreadCents"
				| "sizeShares"
				| "inventoryCapShares"
				| "maxHedgePairSum"
				| "hedgeCapBasis"
				| "minFairPrice"
				| "maxFairPrice"
				| "maxOpenTopBidSum"
				| "minOpenBidDepthUsd"
				| "maxOpenElapsedMinutes"
			>
		>,
): MarketMakerCancel[] {
	if (input.ownOrders.length === 0 || input.tokens.length !== 2) return [];
	const [tokenA, tokenB] = input.tokens;
	if (!tokenA || !tokenB || tokenA.metadata === null) return [];
	const scale = tickScale(tokenA.metadata.tickSize);
	if (scale === null) return [];
	if (tokenB.metadata !== null && tickScale(tokenB.metadata.tickSize) !== scale)
		return [];
	const tops: TickTop[] = [];
	for (const token of [tokenA, tokenB]) {
		const book = token.book;
		if (
			book === null ||
			book.bestBid === null ||
			book.bestAsk === null ||
			!ageIsFresh(
				book.observedAtMs,
				input.nowMs,
				MARKET_MAKER_STALE_AFTER_MS.book,
			)
		) {
			return [];
		}
		const bid = toTicks(book.bestBid, scale);
		const ask = toTicks(book.bestAsk, scale);
		if (
			bid === null ||
			ask === null ||
			bid < 1 ||
			ask > scale - 1 ||
			bid >= ask
		) {
			return [];
		}
		tops.push({ bid, ask });
	}
	const [topA, topB] = tops as [TickTop, TickTop];
	const stale: MarketMakerCancel[] = [];

	if (config.engineVersion === "v1") {
		const smoothed = smoothedFairTicks(
			tokenA,
			tokenB,
			topA,
			topB,
			scale,
			input.nowMs,
			config.maxSpreadCents,
		);
		if (smoothed === null) return [];
		const [effFairATicks, effFairBTicks] = asymmetricCancelFairTicks(
			smoothed,
			scale,
		);
		const fairA = effFairATicks / scale;
		const fairB = effFairBTicks / scale;
		for (const order of input.ownOrders) {
			const isA = order.tokenId === tokenA.tokenId;
			if (!isA && order.tokenId !== tokenB.tokenId) continue;
			const bid = toTicks(order.limitPrice, scale);
			if (bid === null) continue;
			const top = isA ? topA : topB;
			const effectiveFair = isA ? fairA : fairB;
			if (isV1BidStale(effectiveFair, order.limitPrice, bid, top.ask, scale)) {
				stale.push({
					orderId: order.orderId,
					tokenId: order.tokenId,
					level: order.level,
					reason: "stale_bid",
				});
			}
		}
	} else {
		const legs =
			config.engineVersion === "v2"
				? pricePairBids(
						[tokenA, tokenB],
						topA,
						topB,
						scale,
						input.account,
						config,
						input.nowMs,
						isOpenLateGame(input.game, input.nowMs, config),
					)
				: legBidTicks(topA, topB, scale, config);
		if (legs === null) return [];
		for (const order of input.ownOrders) {
			const isA = order.tokenId === tokenA.tokenId;
			if (!isA && order.tokenId !== tokenB.tokenId) continue;
			const bid = toTicks(order.limitPrice, scale);
			if (bid === null) continue;
			const top = isA ? topA : topB;
			const priced = isA ? legs.bidTicks[0] : legs.bidTicks[1];
			if (bid > priced || top.ask <= bid) {
				stale.push({
					orderId: order.orderId,
					tokenId: order.tokenId,
					level: order.level,
					reason: "stale_bid",
				});
			}
		}
	}

	return stale.sort((a, b) =>
		a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
	);
}
