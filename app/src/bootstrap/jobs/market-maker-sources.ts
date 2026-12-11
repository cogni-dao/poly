// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@bootstrap/jobs/market-maker-sources`
 * Purpose: Build the market-maker book and token-rule sources from the slice-1a
 *   market-data facts (task.1791071064): BookTop reads from the market-channel
 *   stream and the CLOB token-metadata reader, mapped into planner types.
 * Scope: Wiring plus pure mappers. Provider types stop here.
 * Invariants:
 *   - PLANNER_OWNS_ITS_TYPES — the feed, planner and session see only
 *     `MarketMakerBookUpdate` and `MarketMakerTokenMetadata`.
 *   - UNKNOWN_IS_UNAVAILABLE — every unavailable BookTop (no snapshot,
 *     one-sided, crossed, stale, desync, sequence gap, disconnected, malformed)
 *     maps to `book: null` with its reason; unavailable metadata maps to null.
 *   - CLOSED_IS_NOT_ACCEPTING — a closed market does not accept orders.
 *   - WALL_CLOCK_STAMPS — books carry `receivedAtWallMs` (the planner ages
 *     facts against the wall clock); rules carry their CLOB read time.
 * Side-effects: one dedicated market-channel socket; CLOB reads.
 * Links: task.1791071064, task.1791071054
 * @internal
 */

import type {
	BookTopRead,
	LoggerPort,
	TokenMetadataRead,
} from "@cogni/poly-market-provider";
import {
	createPolymarketTokenMetadataReader,
	createPolymarketWsClient,
	PolymarketClobPublicClient,
	type PolymarketWsClientHandle,
} from "@cogni/poly-market-provider/adapters/polymarket";

import type {
	MarketMakerBookSource,
	MarketMakerBookUpdate,
	MarketMakerMetadataReader,
} from "@/features/copy-trade/market-maker-lane/facts-feed";
import type { MarketMakerTokenMetadata } from "@/features/copy-trade/market-maker/plan";

export interface MarketMakerSources {
	readonly books: MarketMakerBookSource;
	readonly readMetadata: MarketMakerMetadataReader;
	close(): Promise<void>;
}

/**
 * Paper venue minimum order value, USD: the paper sidecar refuses a BUY under
 * $1.00 (candidate-a validation, 2026-12-11: `Minimum buy order size is
 * $1.00`). PAPER ONLY — the live CLOB's metadata minimum is in shares and a
 * resting post-only order has no notional minimum we can read, so a live
 * venue gets `null` (none) rather than a guessed value.
 */
export const PAPER_VENUE_MIN_ORDER_USDC = 1;

/** Rules cache lifetime: short, so `acceptingOrders` flips reach the planner fast. */
const METADATA_TTL_MS = 30_000;

/** Planner book update from one slice-1a BookTop read. */
export function bookUpdateFromRead(read: BookTopRead): MarketMakerBookUpdate {
	if (read.status === "available") {
		const top = read.top;
		return {
			tokenId: top.tokenId,
			book: {
				bestBid: top.bestBid,
				bestBidShares: top.bestBidSize,
				bestAsk: top.bestAsk,
				bestAskShares: top.bestAskSize,
				observedAtMs: top.receivedAtWallMs,
			},
			unavailableReason: null,
			tickSize: top.tickSize,
			observedAtMs: top.receivedAtWallMs,
		};
	}
	return {
		tokenId: read.tokenId,
		book: null,
		unavailableReason: read.reason,
		tickSize: null,
		observedAtMs: read.receivedAtWallMs,
	};
}

/** Planner token rules from one slice-1a metadata read; null when unavailable. */
export function metadataFromRead(
	read: TokenMetadataRead,
	minOrderUsdc: number | null,
): MarketMakerTokenMetadata | null {
	if (read.status !== "available") return null;
	const meta = read.metadata;
	return {
		tickSize: meta.tickSize,
		minOrderShares: meta.minOrderSize,
		minOrderUsdc,
		// `null` schedule = fees disabled (a known zero); else the taker rate.
		feeRateBps: meta.feeSchedule === null ? 0 : meta.feeSchedule.rate * 10_000,
		negRisk: meta.negRisk,
		acceptingOrders: meta.acceptingOrders && !meta.closed,
		observedAtMs: meta.observedAtMs,
	};
}

/** Book source over a market-channel client: subscribe, map, unsubscribe. */
export function bookSourceFromStream(
	stream: Pick<
		PolymarketWsClientHandle,
		"subscribeAsset" | "unsubscribeAsset" | "onBook"
	>,
): MarketMakerBookSource {
	return {
		subscribe(tokenIds, onUpdate) {
			const off = stream.onBook((read) => {
				const update = bookUpdateFromRead(read);
				if (tokenIds.includes(update.tokenId)) onUpdate(update);
			});
			for (const tokenId of tokenIds) stream.subscribeAsset(tokenId);
			return () => {
				off();
				for (const tokenId of tokenIds) stream.unsubscribeAsset(tokenId);
			};
		},
	};
}

/** Slice-1a sources on a dedicated market-channel socket. */
export function createMarketMakerSources(
	logger: LoggerPort,
	venueKind: "paper" | "live",
): MarketMakerSources | null {
	const minOrderUsdc =
		venueKind === "paper" ? PAPER_VENUE_MIN_ORDER_USDC : null;
	const stream = createPolymarketWsClient({ logger });
	const reader = createPolymarketTokenMetadataReader({
		source: new PolymarketClobPublicClient(),
		ttlMs: METADATA_TTL_MS,
		logger,
	});
	return {
		books: bookSourceFromStream(stream),
		readMetadata: async (conditionId, tokenId) =>
			metadataFromRead(await reader.read(conditionId, tokenId), minOrderUsdc),
		close: () => stream.close(),
	};
}
