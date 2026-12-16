// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker/input-split`
 * Purpose: Split one market-maker planner input into hashed decision facts and
 *   per-run facts, and join them back exactly (task.1791071054).
 * Scope: Pure functions over plain data. No DB, clock, env, logger or network.
 * Invariants:
 *   - JOIN_INVERTS_SPLIT — `join(split(x))` deep-equals `x`.
 *   - DECISION_FACTS_ONLY_ARE_HASHED — book tops rounded to the tick, token
 *     metadata, game state, holdings, foreign exposure and owned orders are
 *     facts. The clock, every observed-at stamp, book sizes and any sub-tick
 *     price residue are run facts, so an unchanged book hashes the same.
 *   - INDEX_ALIGNED — runFacts.tokens[i] belongs to facts.tokens[i].
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/position-gap-run-facts, task.1791071054
 * @internal
 */

import type {
	MarketMakerAccountFacts,
	MarketMakerBookFrame,
	MarketMakerGameState,
	MarketMakerInput,
	MarketMakerOwnOrder,
	MarketMakerTokenFacts,
	MarketMakerTokenMetadata,
} from "./plan";

export const MARKET_MAKER_INPUT_CONTRACT_V1 = "market-maker-facts-v1";

type FactToken = Readonly<{
	tokenId: string;
	outcome: string;
	book: Readonly<{ bestBid: number | null; bestAsk: number | null }> | null;
	metadata: Omit<MarketMakerTokenMetadata, "observedAtMs"> | null;
}>;

export type MarketMakerFactsV1 = Readonly<{
	conditionId: string;
	tokens: readonly FactToken[];
	game: Omit<MarketMakerGameState, "observedAtMs"> | null;
	account: Omit<
		MarketMakerAccountFacts,
		"observedAtMs" | "lastFillAtByToken"
	> | null;
	ownOrders: readonly MarketMakerOwnOrder[];
}>;

export type MarketMakerTokenRunFactV1 = Readonly<{
	bookObservedAtMs: number | null;
	bestBidShares: number | null;
	bestAskShares: number | null;
	/** Raw price only when it differs from the tick-rounded fact. */
	rawBestBid?: number | null;
	rawBestAsk?: number | null;
	bookHistory?: readonly MarketMakerBookFrame[];
	metadataObservedAtMs: number | null;
}>;

export type MarketMakerRunFactsV1 = Readonly<{
	nowMs: number;
	tokens: readonly MarketMakerTokenRunFactV1[];
	gameObservedAtMs: number | null;
	accountObservedAtMs: number | null;
	lastFillAtByToken?: Readonly<Record<string, number>>;
}>;

function roundToTick(price: number | null, tick: number | null): number | null {
	if (price === null || tick === null || !(tick > 0) || tick >= 1) return price;
	if (!Number.isFinite(price)) return price;
	const decimals = Math.max(0, Math.ceil(-Math.log10(tick)) + 1);
	return Number((Math.round(price / tick) * tick).toFixed(decimals));
}

function splitToken(token: MarketMakerTokenFacts): {
	fact: FactToken;
	run: MarketMakerTokenRunFactV1;
} {
	const tick = token.metadata?.tickSize ?? null;
	let book: FactToken["book"] = null;
	let run: MarketMakerTokenRunFactV1 = {
		bookObservedAtMs: null,
		bestBidShares: null,
		bestAskShares: null,
		metadataObservedAtMs: token.metadata?.observedAtMs ?? null,
		...(token.bookHistory !== undefined
			? { bookHistory: token.bookHistory }
			: {}),
	};
	if (token.book !== null) {
		const bestBid = roundToTick(token.book.bestBid, tick);
		const bestAsk = roundToTick(token.book.bestAsk, tick);
		book = { bestBid, bestAsk };
		run = {
			...run,
			bookObservedAtMs: token.book.observedAtMs,
			bestBidShares: token.book.bestBidShares,
			bestAskShares: token.book.bestAskShares,
			...(Object.is(bestBid, token.book.bestBid)
				? {}
				: { rawBestBid: token.book.bestBid }),
			...(Object.is(bestAsk, token.book.bestAsk)
				? {}
				: { rawBestAsk: token.book.bestAsk }),
		};
	}
	let metadata: FactToken["metadata"] = null;
	if (token.metadata !== null) {
		const { observedAtMs: _observedAtMs, ...rest } = token.metadata;
		metadata = rest;
	}
	return {
		fact: { tokenId: token.tokenId, outcome: token.outcome, book, metadata },
		run,
	};
}

export function splitMarketMakerInput(input: MarketMakerInput): {
	facts: MarketMakerFactsV1;
	runFacts: MarketMakerRunFactsV1;
} {
	const tokens = input.tokens.map(splitToken);
	let game: MarketMakerFactsV1["game"] = null;
	if (input.game !== null) {
		const { observedAtMs: _observedAtMs, ...rest } = input.game;
		game = rest;
	}
	let account: MarketMakerFactsV1["account"] = null;
	let lastFillAtByToken: Readonly<Record<string, number>> | undefined;
	if (input.account !== null) {
		const {
			observedAtMs: _observedAtMs,
			lastFillAtByToken: fillStamps,
			...rest
		} = input.account;
		account = rest;
		lastFillAtByToken = fillStamps;
	}
	return {
		facts: {
			conditionId: input.conditionId,
			tokens: tokens.map((token) => token.fact),
			game,
			account,
			ownOrders: input.ownOrders,
		},
		runFacts: {
			nowMs: input.nowMs,
			tokens: tokens.map((token) => token.run),
			gameObservedAtMs: input.game?.observedAtMs ?? null,
			accountObservedAtMs: input.account?.observedAtMs ?? null,
			...(lastFillAtByToken !== undefined ? { lastFillAtByToken } : {}),
		},
	};
}

/** Rebuild the exact planner input of one run. Replay and the runtime both call this. */
export function joinMarketMakerInput(
	facts: MarketMakerFactsV1,
	runFacts: MarketMakerRunFactsV1,
): MarketMakerInput {
	if (facts.tokens.length !== runFacts.tokens.length) {
		throw new Error("market-maker run facts do not align with facts");
	}
	return {
		nowMs: runFacts.nowMs,
		conditionId: facts.conditionId,
		tokens: facts.tokens.map((token, index) => {
			const run = runFacts.tokens[index] as MarketMakerTokenRunFactV1;
			return {
				tokenId: token.tokenId,
				outcome: token.outcome,
				book:
					token.book === null
						? null
						: {
								bestBid:
									run.rawBestBid !== undefined
										? run.rawBestBid
										: token.book.bestBid,
								bestBidShares: run.bestBidShares,
								bestAsk:
									run.rawBestAsk !== undefined
										? run.rawBestAsk
										: token.book.bestAsk,
								bestAskShares: run.bestAskShares,
								observedAtMs: run.bookObservedAtMs ?? Number.NaN,
							},
				...(run.bookHistory !== undefined
					? { bookHistory: run.bookHistory }
					: {}),
				metadata:
					token.metadata === null
						? null
						: {
								...token.metadata,
								observedAtMs: run.metadataObservedAtMs ?? Number.NaN,
							},
			};
		}),
		game:
			facts.game === null
				? null
				: {
						...facts.game,
						observedAtMs: runFacts.gameObservedAtMs ?? Number.NaN,
					},
		account:
			facts.account === null
				? null
				: {
						...facts.account,
						observedAtMs: runFacts.accountObservedAtMs ?? Number.NaN,
						...(runFacts.lastFillAtByToken !== undefined
							? { lastFillAtByToken: runFacts.lastFillAtByToken }
							: {}),
					},
		ownOrders: facts.ownOrders,
	};
}
