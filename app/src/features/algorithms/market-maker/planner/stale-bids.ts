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
 *   - STALE_IS_FAIR_WITHIN_OFFSET — a bid is stale when fair has moved within
 *     the leg's offset of it or through it: the bid the current book prices
 *     for that leg (rules 1–2 + skew/cap/clamp, `pricePairBids`, the rule that placed it) is now
 *     below the owned bid, or the leg's best ask is at or under it. For leg A
 *     this is rule 6 as written (fair minus bid under one tick); leg B's
 *     offset is the pair rule's. A rise in price never makes a bid stale.
 *   - SAME_RULE_NO_CHURN — a bid the planner just placed on this book is never
 *     stale: both read `pricePairBids`.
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
	MARKET_MAKER_STALE_AFTER_MS,
	type MarketMakerCancel,
	type MarketMakerConfig,
	type MarketMakerInput,
	pricePairBids,
	type TickTop,
	tickScale,
	toTicks,
} from "./plan";

/** Version of this check; stamped on the eager decision row. */
export const MARKET_MAKER_STALE_CHECK_VERSION = "market-maker/stale-bids-v1";

/**
 * Owned bids the latest book made stale, as cancel directives with reason
 * `stale_bid`. Reads `nowMs`, both tokens' book and metadata, and `ownOrders`;
 * game and account facts are not needed to withdraw a bid.
 */
export function staleOwnedBids(
	input: Pick<MarketMakerInput, "nowMs" | "tokens" | "ownOrders"> &
		Partial<Pick<MarketMakerInput, "account">>,
	config: Pick<MarketMakerConfig, "pairSum" | "maxSpreadCents"> &
		Partial<
			Pick<
				MarketMakerConfig,
				| "engineVersion"
				| "cancelP95Ms"
				| "sizeShares"
				| "inventoryCapShares"
				| "realizedLegCap"
				| "maxSkewTicks"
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
	const freshAccount =
		input.account &&
		ageIsFresh(
			input.account.observedAtMs,
			input.nowMs,
			MARKET_MAKER_STALE_AFTER_MS.account,
		)
			? input.account
			: null;
	const legs = pricePairBids(
		[tokenA, tokenB],
		topA,
		topB,
		scale,
		freshAccount,
		config,
		input.nowMs,
	);
	if (legs === null) return [];
	const stale: MarketMakerCancel[] = [];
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
	return stale.sort((a, b) =>
		a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0,
	);
}
