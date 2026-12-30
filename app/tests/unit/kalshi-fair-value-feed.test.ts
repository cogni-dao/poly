// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type { VenueStreamState } from "@cogni/poly-market-provider";
import {
	type KalshiEventMarket,
	type KalshiOrderbookFrame,
	KalshiRateLimitError,
	type KalshiWsLiveness,
	type KalshiWsResyncReason,
	type KalshiWsStateEvent,
} from "@cogni/poly-market-provider/adapters/kalshi";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createKalshiFairValueFeed,
	KALSHI_ORDERBOOK_SOURCE_ID,
	type KalshiFairValueWsClientLike,
} from "@/adapters/server/market-data/kalshi-fair-value-feed";
import { resolveMarketMakerEntryConfig } from "@/bootstrap/jobs/market-maker-quote.job";
import { MarketMakerConfigSchema } from "@/features/algorithms/market-maker";
import {
	createMarketMakerFactsFeed,
	type MarketMakerExternalFairMarketInfo,
} from "@/features/algorithms/market-maker/runtime";
import { polyKalshiWsPongTimeoutsTotal } from "@/shared/observability/server/metrics";

const GAME_START_MS = Date.parse("2026-12-28T20:00:00Z");
const EXPIRY_MS = Date.parse("2026-12-29T00:00:00Z");

const NFL_MARKET: MarketMakerExternalFairMarketInfo = {
	conditionId: "0xabc1",
	eventSlug: "nfl-buf-ne-2026-12-28",
	marketSlug: "nfl-buf-ne-2026-12-28",
	seriesSlug: "nfl",
	eventTitle: "Bills vs. Patriots",
	marketTitle: "Bills vs. Patriots",
	sportsMarketType: "moneyline",
	outcomes: ["Patriots", "Bills"], // reversed relative to BUF-YES -> inverted=true
	gameStartMs: GAME_START_MS,
	endDate: "2026-12-29T00:00:00Z",
};

const NBA_MARKET: MarketMakerExternalFairMarketInfo = {
	conditionId: "0xnba1",
	eventSlug: "nba-lal-bos-2026-12-28",
	marketSlug: "nba-lal-bos-2026-12-28",
	seriesSlug: "nba",
	eventTitle: "Lakers vs. Celtics",
	marketTitle: "Lakers vs. Celtics",
	sportsMarketType: "moneyline",
	outcomes: ["Lakers", "Celtics"],
	gameStartMs: GAME_START_MS,
	endDate: "2026-12-29T00:00:00Z",
};

const KALSHI_BUF: KalshiEventMarket = {
	ticker: "KXNFLGAME-26DEC28BUFNE-BUF",
	eventTicker: "KXNFLGAME-26DEC28BUFNE",
	seriesTicker: "KXNFLGAME",
	status: "open",
	eventTitle: "Buffalo Bills vs New England Patriots",
	eventSubTitle: "BUF vs NE",
	title: "Buffalo Bills wins",
	yesSubTitle: "Buffalo Bills",
	floorStrike: null,
	expectedExpirationMs: EXPIRY_MS,
	closeTimeMs: EXPIRY_MS,
};

function makeFakeLogger() {
	const info: Record<string, unknown>[] = [];
	const warn: Record<string, unknown>[] = [];
	return {
		infoLines: info,
		warnLines: warn,
		info: (obj: Record<string, unknown>) => {
			info.push(obj);
		},
		warn: (obj: Record<string, unknown>) => {
			warn.push(obj);
		},
		error: () => {},
		debug: () => {},
		child() {
			return this;
		},
	};
}

function makeFakeWs() {
	let state: VenueStreamState = "disabled";
	let started = 0;
	let stopped = 0;
	let liveness: KalshiWsLiveness | null = null;
	const subscribedHistory: string[][] = [];
	let onFrame: ((frame: KalshiOrderbookFrame) => void) | null = null;
	let onResync: ((reason: KalshiWsResyncReason) => void) | null = null;
	let onState: ((ev: KalshiWsStateEvent) => void) | null = null;

	const factory = (callbacks: {
		readonly onOrderbookFrame: (frame: KalshiOrderbookFrame) => void;
		readonly onResync: (reason: KalshiWsResyncReason) => void;
		readonly onStateChange: (event: KalshiWsStateEvent) => void;
	}): KalshiFairValueWsClientLike => {
		onFrame = callbacks.onOrderbookFrame;
		onResync = callbacks.onResync;
		onState = callbacks.onStateChange;
		return {
			getState: () => state,
			getLiveness: () => liveness,
			subscribeTickers: (tickers) => {
				subscribedHistory.push([...tickers]);
			},
			start: () => {
				started += 1;
				state = "live";
				onState?.({
					state: "live",
					tickerCount:
						subscribedHistory[subscribedHistory.length - 1]?.length ?? 0,
					reconnectAttempt: 0,
					errorCode: null,
				});
			},
			stop: () => {
				stopped += 1;
				state = "disabled";
				onState?.({
					state: "disabled",
					tickerCount: 0,
					reconnectAttempt: 0,
					errorCode: null,
				});
			},
		};
	};

	return {
		factory,
		getState: () => state,
		getStarted: () => started,
		getStopped: () => stopped,
		subscribedHistory,
		emitFrame: (frame: KalshiOrderbookFrame) => onFrame?.(frame),
		emitResync: (reason: KalshiWsResyncReason) => onResync?.(reason),
		emitState: (ev: KalshiWsStateEvent) => onState?.(ev),
		setLiveness: (next: KalshiWsLiveness | null) => {
			liveness = next;
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("KalshiFairValueFeed", () => {
	it("fails closed with zero REST/WS/resolve calls when credentials are missing", async () => {
		const logger = makeFakeLogger();
		const resolveMarket = vi.fn(async () => NFL_MARKET);
		const feed = createKalshiFairValueFeed({
			apiKey: "",
			apiSecret: "",
			logger,
			resolveMarket,
		});

		expect(feed.getState()).toBe("disabled");
		expect(logger.infoLines).toEqual([
			expect.objectContaining({
				state: "disabled",
				ticker_count: 0,
				reconnect_attempt: 0,
				error_code: "credentials_missing",
			}),
		]);

		const sub = feed.register("0xabc1", null, () => {});
		expect(sub.current()).toBeNull();
		expect(resolveMarket).not.toHaveBeenCalled();
		sub.stop();
		feed.close();
	});

	it("opens zero sockets for sd=0s NBA, omits externalFair on v0/v1/v2 facts-feed, and closes when last sub stops", async () => {
		vi.useFakeTimers();
		const logger = makeFakeLogger();
		const ws = makeFakeWs();
		const listSeriesEvents = vi.fn(async () => [KALSHI_BUF]);

		// Verify ABSENT_IS_OLD on facts-feed when externalFair dep is omitted.
		const plainFeed = createMarketMakerFactsFeed({
			assignment: {
				assignmentId: "a1",
				billingAccountId: "b1",
				createdByUserId: "u1",
				conditionId: "0xabc1",
				tokens: [
					{ tokenId: "t0", outcome: "Patriots" },
					{ tokenId: "t1", outcome: "Bills" },
				],
				config: {} as never,
			},
			books: { subscribe: () => () => {} },
			readMetadata: async () => null,
			readGame: async () => null,
			wallNow: () => 1_700_000_000_000,
			logger,
		});
		const plainFacts = plainFeed.current();
		expect(plainFacts).not.toBeNull();
		expect("externalFair" in (plainFacts as object)).toBe(false);
		plainFeed.stop();

		const feed = createKalshiFairValueFeed({
			logger,
			adapter: { listSeriesEvents },
			wsClientFactory: ws.factory,
			registerCoalesceMs: 0,
		});

		const nbaSub = feed.register(NBA_MARKET.conditionId, NBA_MARKET, () => {});
		await vi.runOnlyPendingTimersAsync();
		expect(listSeriesEvents).not.toHaveBeenCalled();
		expect(ws.getStarted()).toBe(0);
		nbaSub.stop();

		const nflSub = feed.register(NFL_MARKET.conditionId, NFL_MARKET, () => {});
		await Promise.resolve();
		await Promise.resolve();
		expect(listSeriesEvents).toHaveBeenCalledWith(
			["KXNFLGAME"],
			expect.any(Object),
		);
		expect(ws.getStarted()).toBe(1);
		expect(ws.subscribedHistory[ws.subscribedHistory.length - 1]).toEqual([
			KALSHI_BUF.ticker,
		]);

		nflSub.stop();
		expect(ws.getStopped()).toBe(1);
		expect(ws.getState()).toBe("disabled");
		feed.close();
	});

	it("emits oriented Stoikov micro-price with wall-clock observedAtMs, sigmaModel: null, coalesces <5e-4 jitter, and wakes facts-feed synchronously at 0 ms", async () => {
		let wallMs = 1_700_000_010_000;
		const logger = makeFakeLogger();
		const ws = makeFakeWs();
		const feed = createKalshiFairValueFeed({
			logger,
			adapter: { listSeriesEvents: async () => [KALSHI_BUF] },
			wsClientFactory: ws.factory,
			registerCoalesceMs: 0,
			now: () => wallMs,
		});

		const wakes: number[] = [];
		const factsFeed = createMarketMakerFactsFeed({
			assignment: {
				assignmentId: "a1",
				billingAccountId: "b1",
				createdByUserId: "u1",
				conditionId: "0xabc1",
				tokens: [
					{ tokenId: "t0", outcome: "Patriots" },
					{ tokenId: "t1", outcome: "Bills" },
				],
				config: {} as never,
			},
			books: { subscribe: () => () => {} },
			readMetadata: async () => null,
			readGame: async () => null,
			wallNow: () => wallMs,
			logger,
			externalFair: { port: feed, market: NFL_MARKET },
		});
		factsFeed.subscribe((ts) => wakes.push(ts));

		await Promise.resolve();
		await Promise.resolve();

		// Exchange ts is far in the past — adapter must stamp wallMs instead.
		ws.emitFrame({
			type: "orderbook_snapshot",
			marketTicker: KALSHI_BUF.ticker,
			sid: 1,
			seq: 1,
			msg: {
				market_ticker: KALSHI_BUF.ticker,
				yes_dollars_fp: [["0.4800", "10.00"]],
				no_dollars_fp: [["0.4600", "30.00"]],
				ts: 1_500_000_000,
			},
			rawFrame: {},
			receiptTimeMs: wallMs,
		});
		// YES micro = 0.495 -> inverted=true (Patriots is NO) -> 0.505
		expect(factsFeed.current()?.externalFair).toEqual({
			pStar: 0.505,
			sigmaModel: null,
			observedAtMs: 1_700_000_010_000,
			sourceId: KALSHI_ORDERBOOK_SOURCE_ID,
		});
		expect(wakes).toEqual([1_700_000_010_000]);

		// Sub-5e-4 jitter must NOT re-stamp observedAtMs or wake.
		wallMs = 1_700_000_010_100;
		ws.emitFrame({
			type: "orderbook_delta",
			marketTicker: KALSHI_BUF.ticker,
			sid: 1,
			seq: 2,
			msg: {
				market_ticker: KALSHI_BUF.ticker,
				side: "yes",
				price_dollars: "0.4800",
				delta_fp: "0.05",
			},
			rawFrame: {},
			receiptTimeMs: wallMs,
		});
		expect(wakes).toEqual([1_700_000_010_000]);
		expect(factsFeed.current()?.externalFair?.observedAtMs).toBe(
			1_700_000_010_000,
		);

		// Larger move >= 5e-4 wakes synchronously (no 500ms throttle).
		wallMs = 1_700_000_010_120;
		ws.emitFrame({
			type: "orderbook_delta",
			marketTicker: KALSHI_BUF.ticker,
			sid: 1,
			seq: 3,
			msg: {
				market_ticker: KALSHI_BUF.ticker,
				side: "yes",
				price_dollars: "0.4900",
				delta_fp: "25.00",
			},
			rawFrame: {},
			receiptTimeMs: wallMs,
		});
		expect(wakes).toHaveLength(2);
		expect(wakes[1]).toBe(1_700_000_010_120);

		// seq_gap / resync invalidates immediately to null and wakes.
		wallMs = 1_700_000_010_200;
		ws.emitResync("seq_gap");
		expect(factsFeed.current()?.externalFair).toBeNull();
		expect(wakes[wakes.length - 1]).toBe(1_700_000_010_200);

		factsFeed.stop();
		feed.close();
	});

	it("lazily resolves metadata on recovery (market=null) and backs off on HTTP 429 halting remaining series", async () => {
		vi.useFakeTimers();
		const logger = makeFakeLogger();
		const ws = makeFakeWs();
		const resolveMarket = vi.fn(async () => NFL_MARKET);
		const listSeriesEvents = vi
			.fn()
			.mockRejectedValueOnce(new KalshiRateLimitError(5_000))
			.mockResolvedValueOnce([KALSHI_BUF]);

		const nhlMarket: MarketMakerExternalFairMarketInfo = {
			conditionId: "0xnhl1",
			eventSlug: "nhl-uta-wsh-2026-12-28",
			marketSlug: "nhl-uta-wsh-2026-12-28",
			seriesSlug: "nhl",
			eventTitle: "Utah Mammoth vs Washington Capitals",
			marketTitle: "Utah Mammoth vs Washington Capitals",
			sportsMarketType: "moneyline",
			outcomes: ["Utah Mammoth", "Capitals"],
			gameStartMs: GAME_START_MS,
		};

		const feed = createKalshiFairValueFeed({
			logger,
			adapter: { listSeriesEvents },
			wsClientFactory: ws.factory,
			resolveMarket,
			registerCoalesceMs: 50,
			reconcileMs: 30_000,
			random: () => 0,
		});

		const sub1 = feed.register("0xabc1", null, () => {});
		const sub2 = feed.register("0xnhl1", nhlMarket, () => {});
		// Allow lazy resolveMarket promise to resolve before coalesce timer fires.
		await Promise.resolve();
		await Promise.resolve();
		expect(resolveMarket).toHaveBeenCalledWith("0xabc1");

		// First coalesced pass includes both KXNFLGAME and KXNHLGAME, hits 429 on first, and halts immediately.
		await vi.advanceTimersByTimeAsync(50);
		expect(listSeriesEvents).toHaveBeenCalledTimes(1);
		expect(listSeriesEvents).toHaveBeenCalledWith(
			["KXNFLGAME"],
			expect.any(Object),
		);
		expect(logger.warnLines[0]).toMatchObject({
			error_code: "rest_429",
			retry_after_ms: 5_000,
		});

		// Backoff respects Retry-After (5_000 ms, jitter=0) rather than waiting full 30s.
		await vi.advanceTimersByTimeAsync(5_000);
		expect(listSeriesEvents.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(ws.getStarted()).toBe(1);

		sub1.stop();
		sub2.stop();
		feed.close();
	});

	it("suppresses register() and pre-armed coalesce timers during active HTTP 429 backoff", async () => {
		vi.useFakeTimers();
		const logger = makeFakeLogger();
		const ws = makeFakeWs();
		let rejectFirst!: (reason?: unknown) => void;
		const listSeriesEvents = vi
			.fn()
			.mockImplementationOnce(
				() =>
					new Promise<KalshiEventMarket[]>((_resolve, reject) => {
						rejectFirst = reject;
					}),
			)
			.mockResolvedValue([KALSHI_BUF]);

		const feed = createKalshiFairValueFeed({
			logger,
			adapter: { listSeriesEvents },
			wsClientFactory: ws.factory,
			registerCoalesceMs: 50,
			reconcileMs: 30_000,
			random: () => 0,
		});

		const sub1 = feed.register("0xabc1", NFL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(50);
		expect(listSeriesEvents).toHaveBeenCalledTimes(1);

		// Registering while reconcile #1 is in-flight sets pendingReconcile; 429 must clear it
		// and suppress both new register() calls and pre-armed coalesce timers until Retry-After expires.
		const sub2 = feed.register("0xabc1", NFL_MARKET, () => {});
		rejectFirst(new KalshiRateLimitError(5_000));
		await Promise.resolve();
		await Promise.resolve();

		const sub3 = feed.register("0xabc1", NFL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(4_999);
		expect(listSeriesEvents).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(1);
		expect(listSeriesEvents).toHaveBeenCalledTimes(2);
		expect(ws.getStarted()).toBe(1);

		sub1.stop();
		sub2.stop();
		sub3.stop();
		feed.close();
	});

	it("resolves a valid v3 entry config through resolveMarketMakerEntryConfig without purged v1 keys", () => {
		const resolved = resolveMarketMakerEntryConfig(
			{
				pairSum: 0.98,
				levels: 1,
				sizeShares: 10,
				maxSpreadCents: 10,
				inventoryCapShares: 50,
				marketCapUsd: 100,
				realizedLegCap: true,
				engineVersion: "v3",
				gamma: 0.5,
				skewMaxLogit: 0.45,
				maxFeedAgeMs: 1_000,
				queueCostCents: 1,
				adverseFreezeCents: 2,
				sellUnwindEnabled: true,
			},
			{ kind: "ranked_universe", version: "v1", liveSlots: 2 },
			2,
			"paper",
		);
		expect(resolved).not.toBeNull();
		expect(resolved?.engineVersion).toBe("v3");
		expect(MarketMakerConfigSchema.safeParse(resolved).success).toBe(true);
	});

	it("advances observedAtMs from server-proven getLiveness() on matching epoch without waking, freezes on disconnect/epoch mismatch, and counts pong_timeout", async () => {
		let wallMs = 1_700_000_100_000;
		const logger = makeFakeLogger();
		const ws = makeFakeWs();
		const feed = createKalshiFairValueFeed({
			logger,
			adapter: { listSeriesEvents: async () => [KALSHI_BUF] },
			wsClientFactory: ws.factory,
			registerCoalesceMs: 0,
			now: () => wallMs,
		});

		const wakes: number[] = [];
		const sub = feed.register(NFL_MARKET.conditionId, NFL_MARKET, (ts) =>
			wakes.push(ts),
		);
		await Promise.resolve();
		await Promise.resolve();

		ws.setLiveness({ connectionEpoch: 1, lastLiveAtMs: wallMs });
		ws.emitFrame({
			type: "orderbook_snapshot",
			marketTicker: KALSHI_BUF.ticker,
			sid: 1,
			seq: 1,
			msg: {
				market_ticker: KALSHI_BUF.ticker,
				yes_dollars_fp: [["0.4800", "10.00"]],
				no_dollars_fp: [["0.4600", "30.00"]],
			},
			rawFrame: {},
			receiptTimeMs: wallMs,
			connectionEpoch: 1,
		});
		expect(wakes).toEqual([1_700_000_100_000]);

		// Quiet book with live pong on same epoch: observedAtMs advances without waking.
		wallMs = 1_700_000_112_000;
		ws.setLiveness({ connectionEpoch: 1, lastLiveAtMs: 1_700_000_111_500 });
		expect(sub.current()?.observedAtMs).toBe(1_700_000_111_500);
		expect(wakes).toHaveLength(1);

		// Epoch mismatch freezes observedAtMs at lastBookChangeAtMs (never uses now()).
		ws.setLiveness({ connectionEpoch: 2, lastLiveAtMs: wallMs });
		expect(sub.current()?.observedAtMs).toBe(1_700_000_100_000);

		// Disconnect / null liveness freezes observedAtMs and logs bounded ages on pong_timeout.
		ws.setLiveness(null);
		expect(sub.current()?.observedAtMs).toBe(1_700_000_100_000);

		const beforeMetric = await polyKalshiWsPongTimeoutsTotal.get();
		const beforeVal =
			beforeMetric.values.find((v) => v.labels.channel === "orderbook_delta")
				?.value ?? 0;
		ws.emitState({
			state: "reconnecting",
			tickerCount: 1,
			reconnectAttempt: 1,
			errorCode: "pong_timeout",
		});
		const afterMetric = await polyKalshiWsPongTimeoutsTotal.get();
		const afterVal =
			afterMetric.values.find((v) => v.labels.channel === "orderbook_delta")
				?.value ?? 0;
		expect(afterVal).toBe(beforeVal + 1);
		expect(logger.infoLines[logger.infoLines.length - 1]).toMatchObject({
			error_code: "pong_timeout",
			liveness_age_ms: null,
			book_change_age_ms: 12_000,
		});

		sub.stop();
		feed.close();
	});
});
