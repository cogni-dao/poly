// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/copy-trade/market-maker/input-split`
 * Purpose: Split one market-maker planner input into hashed decision facts and
 *   per-run facts, and join them back exactly (`market-maker-facts-v2`).
 * Scope: Pure functions over plain data. No DB, clock, env, logger or network.
 * Invariants:
 *   - JOIN_INVERTS_SPLIT — `join(split(x))` deep-equals `x`.
 *   - DECISION_FACTS_ONLY_ARE_HASHED — tick-rounded book tops, 5 s frame
 *     prices (`bookHistory`), token metadata, game state, holdings, foreign
 *     exposure, and owned order decision fields (`limitPrice`, `shares`,
 *     `fairAtPlacement`, `gameStateKeyAtPlacement`) are hashed facts. The clock
 *     (`nowMs`), every `observedAtMs` / `placedAtMs` / `lastFillAtMs` /
 *     `scoreChangedAtMs` stamp, book sizes, and sub-tick price residue are run
 *     facts.
 *   - INDEX_ALIGNED — runFacts.tokens[i] belongs to facts.tokens[i].
 * Side-effects: none
 * Links: https://poly.cognidao.org/knowledge/market-maker-pricing-engine,
 *   https://poly.cognidao.org/knowledge/position-gap-run-facts, task.1791071076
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

export const MARKET_MAKER_INPUT_CONTRACT_V2 = "market-maker-facts-v2";

type FactBookFrame = Readonly<{
	bestBid: number;
	bestAsk: number;
}>;

type RunBookFrame = Readonly<{
	observedAtMs: number;
	bidDepthWithin2c?: number;
	/** Raw price only when it differs from the tick-rounded fact. */
	rawBestBid?: number;
	rawBestAsk?: number;
}>;

type FactToken = Readonly<{
	tokenId: string;
	outcome: string;
	book: Readonly<{ bestBid: number | null; bestAsk: number | null }> | null;
	bookHistory?: readonly FactBookFrame[];
	metadata: Omit<MarketMakerTokenMetadata, "observedAtMs"> | null;
}>;

export type MarketMakerFactOwnOrderV2 = Omit<MarketMakerOwnOrder, "placedAtMs">;

export type MarketMakerFactsV2 = Readonly<{
	conditionId: string;
	tokens: readonly FactToken[];
	game: Omit<MarketMakerGameState, "observedAtMs" | "scoreChangedAtMs"> | null;
	account: Omit<
		MarketMakerAccountFacts,
		"observedAtMs" | "lastFillAtByToken"
	> | null;
	ownOrders: readonly MarketMakerFactOwnOrderV2[];
}>;

export type MarketMakerTokenRunFactV2 = Readonly<{
	bookObservedAtMs: number | null;
	bestBidShares: number | null;
	bestAskShares: number | null;
	/** Raw price only when it differs from the tick-rounded fact. */
	rawBestBid?: number | null;
	rawBestAsk?: number | null;
	bookHistoryFrames?: readonly RunBookFrame[];
	metadataObservedAtMs: number | null;
}>;

export type MarketMakerRunFactsV2 = Readonly<{
	nowMs: number;
	tokens: readonly MarketMakerTokenRunFactV2[];
	gameObservedAtMs: number | null;
	gameScoreChangedAtMs?: number | null;
	accountObservedAtMs: number | null;
	lastFillAtByToken?: Readonly<Record<string, number>>;
	ownOrderPlacedAtMs?: readonly (number | null)[];
}>;

function roundToTick(price: number | null, tick: number | null): number | null {
	if (price === null || tick === null || !(tick > 0) || tick >= 1) return price;
	if (!Number.isFinite(price)) return price;
	const decimals = Math.max(0, Math.ceil(-Math.log10(tick)) + 1);
	return Number((Math.round(price / tick) * tick).toFixed(decimals));
}

function splitBookHistory(
	history: readonly MarketMakerBookFrame[] | undefined,
	tick: number | null,
): {
	factFrames?: readonly FactBookFrame[];
	runFrames?: readonly RunBookFrame[];
} {
	if (history === undefined) return {};
	const factFrames: FactBookFrame[] = [];
	const runFrames: RunBookFrame[] = [];
	for (const frame of history) {
		const roundedBid = roundToTick(frame.bestBid, tick) ?? frame.bestBid;
		const roundedAsk = roundToTick(frame.bestAsk, tick) ?? frame.bestAsk;
		factFrames.push({ bestBid: roundedBid, bestAsk: roundedAsk });
		runFrames.push({
			observedAtMs: frame.observedAtMs,
			...(frame.bidDepthWithin2c !== undefined
				? { bidDepthWithin2c: frame.bidDepthWithin2c }
				: {}),
			...(Object.is(roundedBid, frame.bestBid)
				? {}
				: { rawBestBid: frame.bestBid }),
			...(Object.is(roundedAsk, frame.bestAsk)
				? {}
				: { rawBestAsk: frame.bestAsk }),
		});
	}
	return { factFrames, runFrames };
}

function splitToken(token: MarketMakerTokenFacts): {
	fact: FactToken;
	run: MarketMakerTokenRunFactV2;
} {
	const tick = token.metadata?.tickSize ?? null;
	const historySplit = splitBookHistory(token.bookHistory, tick);
	let book: FactToken["book"] = null;
	let run: MarketMakerTokenRunFactV2 = {
		bookObservedAtMs: null,
		bestBidShares: null,
		bestAskShares: null,
		metadataObservedAtMs: token.metadata?.observedAtMs ?? null,
		...(historySplit.runFrames !== undefined
			? { bookHistoryFrames: historySplit.runFrames }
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
		fact: {
			tokenId: token.tokenId,
			outcome: token.outcome,
			book,
			...(historySplit.factFrames !== undefined
				? { bookHistory: historySplit.factFrames }
				: {}),
			metadata,
		},
		run,
	};
}

export function splitMarketMakerInput(input: MarketMakerInput): {
	facts: MarketMakerFactsV2;
	runFacts: MarketMakerRunFactsV2;
} {
	const tokens = input.tokens.map(splitToken);
	let game: MarketMakerFactsV2["game"] = null;
	let gameScoreChangedAtMs: number | null | undefined;
	let hasGameScoreChangedAt = false;
	if (input.game !== null) {
		const {
			observedAtMs: _observedAtMs,
			scoreChangedAtMs,
			...rest
		} = input.game;
		game = rest;
		if (
			Object.hasOwn(input.game, "scoreChangedAtMs") &&
			scoreChangedAtMs !== undefined
		) {
			hasGameScoreChangedAt = true;
			gameScoreChangedAtMs = scoreChangedAtMs;
		}
	}
	let account: MarketMakerFactsV2["account"] = null;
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
	let hasAnyPlacedAt = false;
	const placedAtStamps: (number | null)[] = [];
	const factOrders: MarketMakerFactOwnOrderV2[] = input.ownOrders.map(
		(order) => {
			const { placedAtMs, ...rest } = order;
			if (placedAtMs !== undefined) {
				hasAnyPlacedAt = true;
				placedAtStamps.push(placedAtMs);
			} else {
				placedAtStamps.push(null);
			}
			return rest;
		},
	);
	return {
		facts: {
			conditionId: input.conditionId,
			tokens: tokens.map((token) => token.fact),
			game,
			account,
			ownOrders: factOrders,
		},
		runFacts: {
			nowMs: input.nowMs,
			tokens: tokens.map((token) => token.run),
			gameObservedAtMs: input.game?.observedAtMs ?? null,
			...(hasGameScoreChangedAt && gameScoreChangedAtMs !== undefined
				? { gameScoreChangedAtMs }
				: {}),
			accountObservedAtMs: input.account?.observedAtMs ?? null,
			...(lastFillAtByToken !== undefined ? { lastFillAtByToken } : {}),
			...(hasAnyPlacedAt ? { ownOrderPlacedAtMs: placedAtStamps } : {}),
		},
	};
}

/** Rebuild the exact planner input of one run. Replay and the runtime both call this. */
export function joinMarketMakerInput(
	facts: MarketMakerFactsV2,
	runFacts: MarketMakerRunFactsV2,
): MarketMakerInput {
	if (facts.tokens.length !== runFacts.tokens.length) {
		throw new Error("market-maker run facts do not align with facts");
	}
	if (
		runFacts.ownOrderPlacedAtMs !== undefined &&
		runFacts.ownOrderPlacedAtMs.length !== facts.ownOrders.length
	) {
		throw new Error("market-maker order run facts do not align with facts");
	}
	return {
		nowMs: runFacts.nowMs,
		conditionId: facts.conditionId,
		tokens: facts.tokens.map((token, index) => {
			const run = runFacts.tokens[index] as MarketMakerTokenRunFactV2;
			let bookHistory: MarketMakerBookFrame[] | undefined;
			if (token.bookHistory !== undefined) {
				const frames = run.bookHistoryFrames ?? [];
				if (frames.length !== token.bookHistory.length) {
					throw new Error(
						"market-maker bookHistory run facts do not align with facts",
					);
				}
				bookHistory = token.bookHistory.map((factFrame, frameIndex) => {
					const runFrame = frames[frameIndex] as RunBookFrame;
					return {
						bestBid:
							runFrame.rawBestBid !== undefined
								? runFrame.rawBestBid
								: factFrame.bestBid,
						bestAsk:
							runFrame.rawBestAsk !== undefined
								? runFrame.rawBestAsk
								: factFrame.bestAsk,
						observedAtMs: runFrame.observedAtMs,
						...(runFrame.bidDepthWithin2c !== undefined
							? { bidDepthWithin2c: runFrame.bidDepthWithin2c }
							: {}),
					};
				});
			}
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
				...(bookHistory !== undefined ? { bookHistory } : {}),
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
						...(runFacts.gameScoreChangedAtMs !== undefined
							? { scoreChangedAtMs: runFacts.gameScoreChangedAtMs }
							: {}),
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
		ownOrders: facts.ownOrders.map((order, index) => {
			const placedAtMs = runFacts.ownOrderPlacedAtMs?.[index];
			return placedAtMs !== null && placedAtMs !== undefined
				? { ...order, placedAtMs }
				: { ...order };
		}),
	};
}
