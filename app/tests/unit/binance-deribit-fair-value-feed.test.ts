// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
	BINANCE_DERIBIT_SOURCE_ID,
	type BinanceWsLike,
	composeExternalFairPorts,
	computeCryptoDigitalProb,
	createBinanceDeribitFairValueFeed,
	interpolateDeribitSurfaceIv,
	parseBinance5mKlinesResponse,
	parseBinanceBookTickerFrame,
	parseCryptoDigitalMarket,
	parseDeribitExpiryMs,
	parseDeribitOptionSurface,
} from "@/adapters/server/market-data/binance-deribit-fair-value-feed";
import {
	createMarketMakerFactsFeed,
	type MarketMakerExternalFairFact,
	type MarketMakerExternalFairMarketInfo,
	type MarketMakerExternalFairPort,
} from "@/features/algorithms/market-maker/runtime";
import {
	type MarketMakerV3Config,
	planV3Intelligent,
} from "@/features/algorithms/market-maker/v3-intelligent";
import {
	aggregateKlinesToHourlyRv,
	blendTotalVariance,
	buildCausalDiurnalVarianceProfile,
	computeDiurnalVarianceFraction,
	computeDiurnalVarianceMultiplier,
	computeRealizedVolFromHourlyRv,
	createCryptoRvSviEnsembleEvaluator,
	cryptoDistributionFairValueModel,
	DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_WEIGHT,
	evaluateCryptoDistributionFairValue,
	fitRawSviSlice,
} from "@/features/fair-value";

const BASE_NOW_MS = Date.parse("2026-12-30T04:00:00Z");
const EXPIRY_ISO = "2026-12-31T17:00:00Z";
const EXPIRY_MS = Date.parse(EXPIRY_ISO);

const BTC_DIGITAL_MARKET: MarketMakerExternalFairMarketInfo = {
	conditionId: "0xbtc1",
	eventSlug: "bitcoin-above-on-december-31",
	marketSlug: "bitcoin-above-90000-on-december-31",
	seriesSlug: "btc-daily",
	eventTitle: "Bitcoin above ___ on December 31?",
	marketTitle:
		"Will the price of Bitcoin be above $90,000 on December 31, 2026?",
	sportsMarketType: null,
	outcomes: ["Yes", "No"],
	gameStartMs: null,
	endDate: EXPIRY_ISO,
};

const ETH_DIGITAL_INVERTED: MarketMakerExternalFairMarketInfo = {
	conditionId: "0xeth1",
	eventSlug: "ethereum-below-on-december-31",
	marketSlug: "ethereum-below-3k-on-december-31",
	seriesSlug: "eth-daily",
	eventTitle: "Ethereum below ___ on December 31?",
	marketTitle: "ETH below $3.5k on Dec 31, 2026, 12pm ET?",
	sportsMarketType: null,
	outcomes: ["No", "Yes"],
	gameStartMs: null,
	endDate: EXPIRY_ISO,
};

const NFL_MARKET: MarketMakerExternalFairMarketInfo = {
	conditionId: "0xnfl1",
	eventSlug: "nfl-buf-ne-2026-12-31",
	marketSlug: "nfl-buf-ne-2026-12-31",
	seriesSlug: "nfl",
	eventTitle: "Bills vs. Patriots",
	marketTitle: "Bills vs. Patriots",
	sportsMarketType: "moneyline",
	outcomes: ["Patriots", "Bills"],
	gameStartMs: BASE_NOW_MS,
	endDate: EXPIRY_ISO,
};

function makeFakeLogger() {
	const infoLines: Record<string, unknown>[] = [];
	const warnLines: Record<string, unknown>[] = [];
	return {
		infoLines,
		warnLines,
		info(obj: Record<string, unknown>) {
			infoLines.push(obj);
		},
		warn(obj: Record<string, unknown>) {
			warnLines.push(obj);
		},
	};
}

class FakeWebSocket implements BinanceWsLike {
	readonly url: string;
	readyState = 0;
	closed = false;
	private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

	constructor(url: string) {
		this.url = url;
	}

	addEventListener(
		type: "open" | "message" | "error" | "close",
		listener: (event: unknown) => void,
	): void {
		let set = this.listeners.get(type);
		if (!set) {
			set = new Set();
			this.listeners.set(type, set);
		}
		set.add(listener);
	}

	removeEventListener(
		type: "open" | "message" | "error" | "close",
		listener: (event: unknown) => void,
	): void {
		this.listeners.get(type)?.delete(listener);
	}

	emit(
		type: "open" | "message" | "error" | "close",
		event: unknown = {},
	): void {
		for (const listener of [...(this.listeners.get(type) ?? [])]) {
			listener(event);
		}
	}

	open(): void {
		this.readyState = 1;
		this.emit("open", {});
	}

	sendTicker(
		symbol: "BTCUSDT" | "ETHUSDT",
		bid: string,
		ask: string,
		bidQty = "2.0",
		askQty = "2.0",
	): void {
		this.emit("message", {
			data: JSON.stringify({
				stream: `${symbol.toLowerCase()}@bookTicker`,
				data: { s: symbol, b: bid, a: ask, B: bidQty, A: askQty },
			}),
		});
	}

	close(): void {
		this.closed = true;
		this.readyState = 3;
	}
}

function makeDeribitPayload(
	currency: "BTC" | "ETH",
	opts?: { readonly ivPct?: number; readonly forward?: number },
) {
	const iv = opts?.ivPct ?? 60;
	const fwd = opts?.forward ?? (currency === "BTC" ? 90_000 : 3_200);
	const lowK = currency === "BTC" ? 85_000 : 3_000;
	const highK = currency === "BTC" ? 95_000 : 3_500;
	return {
		result: [
			{
				instrument_name: `${currency}-31DEC26-${lowK}-P`,
				underlying_price: fwd,
				mark_iv: iv + 4,
				creation_timestamp: BASE_NOW_MS,
			},
			{
				instrument_name: `${currency}-31DEC26-${lowK}-C`,
				underlying_price: fwd,
				mark_iv: iv + 10,
				creation_timestamp: BASE_NOW_MS - 1_000,
			},
			{
				instrument_name: `${currency}-31DEC26-${fwd}-C`,
				underlying_price: fwd,
				mark_iv: iv,
				creation_timestamp: BASE_NOW_MS,
			},
			{
				instrument_name: `${currency}-31DEC26-${highK}-C`,
				underlying_price: fwd,
				mark_iv: iv + 2,
				creation_timestamp: BASE_NOW_MS,
			},
			{
				instrument_name: `${currency}-2JAN27-${fwd}-C`,
				underlying_price: fwd,
				mark_iv: iv + 5,
				creation_timestamp: BASE_NOW_MS,
			},
		],
	};
}

function makeJsonResponse(
	body: unknown,
	status = 200,
	headers?: Record<string, string>,
) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			...(headers ?? {}),
		},
	});
}

afterEach(() => {
	vi.useRealTimers();
});

describe("BinanceDeribitFairValueFeed pure parsers and pricing", () => {
	it("parses valid BTC/ETH daily and hourly digital markets and rejects non-digital shapes", () => {
		const btc = parseCryptoDigitalMarket(BTC_DIGITAL_MARKET);
		expect(btc).toEqual({
			conditionId: "0xbtc1",
			symbol: "BTCUSDT",
			currency: "BTC",
			strike: 90_000,
			direction: "above",
			inverted: false,
			expiryAtMs: EXPIRY_MS,
		});

		const eth = parseCryptoDigitalMarket(ETH_DIGITAL_INVERTED);
		expect(eth).toEqual({
			conditionId: "0xeth1",
			symbol: "ETHUSDT",
			currency: "ETH",
			strike: 3_500,
			direction: "below",
			inverted: true,
			expiryAtMs: EXPIRY_MS,
		});

		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				marketTitle: "Will BTC be over $95k on Dec 31, 2026?",
			})?.strike,
		).toBe(95_000);
		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				marketTitle: "Will Bitcoin close under $88,500 on December 31, 2026?",
			}),
		).toMatchObject({ strike: 88_500, direction: "below" });

		// Rejections
		expect(parseCryptoDigitalMarket(NFL_MARKET)).toBeNull();
		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				marketTitle: "Will Bitcoin reach $100,000 before January?",
			}),
		).toBeNull();
		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				marketTitle: "Will Bitcoin dip to $80,000 on December 31?",
			}),
		).toBeNull();
		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				marketTitle: "Will Bitcoin be between $88,000 and $92,000 on Dec 31?",
			}),
		).toBeNull();
		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				marketTitle: "Bitcoin up or down on December 31?",
			}),
		).toBeNull();
		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				marketTitle: "Will BTC ETF inflows be above $500m on Dec 31?",
			}),
		).toBeNull();
		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				marketTitle: "Will BTC dominance be above 55% on Dec 31?",
			}),
		).toBeNull();
		expect(
			parseCryptoDigitalMarket({ ...BTC_DIGITAL_MARKET, endDate: null }),
		).toBeNull();
		expect(
			parseCryptoDigitalMarket({
				...BTC_DIGITAL_MARKET,
				outcomes: ["Up", "Down"],
			}),
		).toBeNull();
	});

	it("parses Binance bookTicker micro-price and rejects malformed/crossed frames", () => {
		const frame = JSON.stringify({
			stream: "btcusdt@bookTicker",
			data: { s: "BTCUSDT", b: "90000", a: "90010", B: "3", A: "1" },
		});
		const parsed = parseBinanceBookTickerFrame(frame);
		expect(parsed).toEqual({
			symbol: "BTCUSDT",
			bestBid: 90_000,
			bestAsk: 90_010,
			microPrice: 90_007.5,
		});
		expect(
			parseBinanceBookTickerFrame(
				JSON.stringify({ s: "ETHUSDT", b: "3200", a: "3202" }),
			),
		).toEqual({
			symbol: "ETHUSDT",
			bestBid: 3_200,
			bestAsk: 3_202,
			microPrice: 3_201,
		});
		expect(
			parseBinanceBookTickerFrame(
				JSON.stringify({ s: "SOLUSDT", b: "150", a: "151" }),
			),
		).toBeNull();
		expect(
			parseBinanceBookTickerFrame(
				JSON.stringify({ s: "BTCUSDT", b: "90020", a: "90010" }),
			),
		).toBeNull();
		expect(
			parseBinanceBookTickerFrame(
				JSON.stringify({
					s: "BTCUSDT",
					b: "90000",
					a: "90010",
					B: "0",
					A: "2",
				}),
			),
		).toBeNull();
		expect(parseBinanceBookTickerFrame("not-json")).toBeNull();
	});

	it("validates Deribit expiries, selects OTM surface points, and interpolates IV cleanly", () => {
		expect(parseDeribitExpiryMs("31DEC26")).toBe(
			Date.parse("2026-12-31T08:00:00Z"),
		);
		expect(parseDeribitExpiryMs("31FEB27")).toBeNull();
		expect(parseDeribitExpiryMs("0JAN27")).toBeNull();

		const surface = parseDeribitOptionSurface(
			makeDeribitPayload("BTC"),
			"BTC",
			BASE_NOW_MS,
		);
		if (!surface) throw new Error("expected BTC surface");
		// Strike 85_000 picks P (iv=0.64) rather than C (iv=0.70)
		expect(surface.slices[0]?.points[0]).toEqual({
			strike: 85_000,
			iv: 0.64,
		});
		const interp = interpolateDeribitSurfaceIv(
			surface,
			90_000,
			Date.parse("2027-01-01T08:00:00Z"),
			BASE_NOW_MS,
		);
		if (interp === null) throw new Error("expected interpolated IV");
		expect(interp).toBeGreaterThan(0.6);
		expect(interp).toBeLessThan(0.65);

		// Calendar inversion falls back to nearest expiry flat IV without returning NaN.
		const invertedSurface = parseDeribitOptionSurface(
			{
				result: [
					{
						instrument_name: "BTC-31DEC26-90000-C",
						underlying_price: 90_000,
						mark_iv: 120,
						creation_timestamp: BASE_NOW_MS,
					},
					{
						instrument_name: "BTC-2JAN27-90000-C",
						underlying_price: 90_000,
						mark_iv: 30,
						creation_timestamp: BASE_NOW_MS,
					},
				],
			},
			"BTC",
			BASE_NOW_MS,
		);
		if (!invertedSurface) throw new Error("expected inverted surface");
		expect(
			interpolateDeribitSurfaceIv(
				invertedSurface,
				90_000,
				Date.parse("2026-12-31T12:00:00Z"),
				BASE_NOW_MS,
			),
		).toBeCloseTo(1.2, 6);
	});

	it("preserves digital probability symmetry, orientation, monotonicity, and strict interior clamps", () => {
		const above = computeCryptoDigitalProb({
			spot: 91_000,
			strike: 90_000,
			sigmaAnn: 0.6,
			tYears: 1 / 365,
			direction: "above",
			inverted: false,
		});
		const below = computeCryptoDigitalProb({
			spot: 91_000,
			strike: 90_000,
			sigmaAnn: 0.6,
			tYears: 1 / 365,
			direction: "below",
			inverted: false,
		});
		const invertedAbove = computeCryptoDigitalProb({
			spot: 91_000,
			strike: 90_000,
			sigmaAnn: 0.6,
			tYears: 1 / 365,
			direction: "above",
			inverted: true,
		});
		if (above === null || below === null || invertedAbove === null) {
			throw new Error("expected valid probabilities");
		}
		expect(above + below).toBeCloseTo(1, 10);
		expect(above + invertedAbove).toBeCloseTo(1, 10);

		const higherSpot = computeCryptoDigitalProb({
			spot: 93_000,
			strike: 90_000,
			sigmaAnn: 0.6,
			tYears: 1 / 365,
			direction: "above",
			inverted: false,
		});
		if (higherSpot === null) throw new Error("expected higherSpot probability");
		expect(higherSpot).toBeGreaterThan(above);
		expect(
			computeCryptoDigitalProb({
				spot: 1_000_000,
				strike: 90_000,
				sigmaAnn: 0.1,
				tYears: 1 / 365,
				direction: "above",
				inverted: false,
			}),
		).toBe(1 - 1e-4);
	});
});

describe("BinanceDeribitFairValueFeed lifecycle and integration", () => {
	it("stays completely disabled with zero WS/REST/resolve calls when enabled is omitted or false", () => {
		const logger = makeFakeLogger();
		const wsFactory = vi.fn(() => new FakeWebSocket("wss://unused"));
		const fetchImpl = vi.fn();
		const resolveMarket = vi.fn(async () => BTC_DIGITAL_MARKET);

		const feed = createBinanceDeribitFairValueFeed({
			logger,
			webSocketFactory: wsFactory,
			fetchImpl: fetchImpl as unknown as typeof fetch,
			resolveMarket,
		});
		expect(feed.getState()).toBe("disabled");
		expect(logger.infoLines).toEqual([
			expect.objectContaining({
				state: "disabled",
				symbol_count: 0,
				reconnect_attempt: 0,
				error_code: "disabled_by_config",
			}),
		]);
		const sub = feed.register("0xbtc1", null, () => {});
		expect(sub.current()).toBeNull();
		expect(wsFactory).not.toHaveBeenCalled();
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(resolveMarket).not.toHaveBeenCalled();
		sub.stop();
		feed.close();
	});

	it("opens lazily only for crypto digital markets, emits facts, enforces liveness & fail-closed rules, and closes on empty", async () => {
		vi.useFakeTimers();
		let nowMs = BASE_NOW_MS;
		const sockets: FakeWebSocket[] = [];
		const fetchImpl = vi.fn(async () =>
			makeJsonResponse(makeDeribitPayload("BTC")),
		);
		const logger = makeFakeLogger();

		const feed = createBinanceDeribitFairValueFeed({
			enabled: true,
			logger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			maxIvAgeMs: 120_000,
			wsIdleTimeoutMs: 10_000,
			deribitPollMs: 60_000,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		// Sports market opens zero sockets or REST requests.
		const sportsSub = feed.register("0xnfl1", NFL_MARKET, () => {});
		expect(sportsSub.current()).toBeNull();
		expect(sockets).toHaveLength(0);
		expect(fetchImpl).not.toHaveBeenCalled();

		const updates: number[] = [];
		const btcSub = feed.register("0xbtc1", BTC_DIGITAL_MARKET, (ts) => {
			updates.push(ts);
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(sockets).toHaveLength(1);
		expect(sockets[0]?.url).toContain("btcusdt@bookTicker");
		expect(fetchImpl).toHaveBeenCalledTimes(1);

		const ws = sockets[0];
		if (!ws) throw new Error("expected first socket");
		ws.open();
		expect(feed.getState()).toBe("live");

		ws.sendTicker("BTCUSDT", "90495", "90505");
		const fact1 = btcSub.current();
		if (!fact1) throw new Error("expected initial fact");
		expect(fact1.sourceId).toBe(BINANCE_DERIBIT_SOURCE_ID);
		expect(fact1.sigmaModel).toBeNull();
		expect(fact1.observedAtMs).toBe(nowMs);
		expect(updates).toHaveLength(1);

		// Quiet same-price frame advances observedAtMs without emitting a duplicate push.
		nowMs += 2_000;
		ws.sendTicker("BTCUSDT", "90495", "90505");
		expect(btcSub.current()?.observedAtMs).toBe(nowMs);
		expect(updates).toHaveLength(1);

		// Large move emits synchronously.
		nowMs += 500;
		ws.sendTicker("BTCUSDT", "92000", "92010");
		expect(btcSub.current()?.pStar).toBeGreaterThan(fact1.pStar);
		expect(updates).toHaveLength(2);

		// WS close triggers reconnect fail-closed.
		ws.emit("close", {});
		expect(feed.getState()).toBe("reconnecting");
		expect(btcSub.current()).toBeNull();

		// Reconnect after 1s backoff (jitter=0).
		nowMs += 1_000;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(sockets.length).toBeGreaterThanOrEqual(2);
		const ws2 = sockets[sockets.length - 1];
		if (!ws2) throw new Error("expected reconnect socket");
		ws2.open();
		ws2.sendTicker("BTCUSDT", "91000", "91010");
		expect(btcSub.current()).not.toBeNull();

		// Idle timeout fails closed.
		nowMs += 10_000;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(feed.getState()).toBe("reconnecting");
		expect(btcSub.current()).toBeNull();

		// Stale Deribit IV (> maxIvAgeMs) fails closed even while WS is live with fresh spot.
		nowMs += 130_000;
		const ws3 = sockets[sockets.length - 1];
		if (!ws3) throw new Error("expected post-idle socket");
		ws3.open();
		ws3.sendTicker("BTCUSDT", "91000", "91010");
		expect(btcSub.current()).toBeNull();

		// Stopping last sub closes socket and transitions disabled.
		btcSub.stop();
		sportsSub.stop();
		expect(feed.getState()).toBe("disabled");
		expect(sockets.every((s) => s.closed)).toBe(true);
		feed.close();
	});

	it("preserves WS backoff on same-symbol register, times out hung handshakes, ignores superseded sockets, and suppresses intentional abort warns", async () => {
		vi.useFakeTimers();
		let nowMs = BASE_NOW_MS;
		const sockets: FakeWebSocket[] = [];
		const logger = makeFakeLogger();
		let abortObserved = false;

		const feed = createBinanceDeribitFairValueFeed({
			enabled: true,
			logger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			wsIdleTimeoutMs: 5_000,
			deribitPollMs: 60_000,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn((_url, init) => {
				const sig = (init as RequestInit | undefined)?.signal;
				return new Promise<Response>((_resolve, reject) => {
					sig?.addEventListener("abort", () => {
						abortObserved = true;
						const err = new Error("aborted");
						err.name = "AbortError";
						reject(err);
					});
				});
			}) as unknown as typeof fetch,
		});

		const sub1 = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(sockets).toHaveLength(1);
		const hungSocket = sockets[0];
		if (!hungSocket) throw new Error("expected hung socket");

		// Never emits open -> handshake idle watchdog triggers reconnect at 5s.
		nowMs += 5_000;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(feed.getState()).toBe("reconnecting");
		expect(hungSocket.closed).toBe(true);

		// Registering a second BTC market during 1s backoff must NOT bypass wsReconnectTimer.
		const sub2 = feed.register(
			"0xbtc2",
			{ ...BTC_DIGITAL_MARKET, conditionId: "0xbtc2" },
			() => {},
		);
		expect(sockets).toHaveLength(1);
		expect(feed.getState()).toBe("reconnecting");

		// Superseded hung socket events must be ignored cleanly.
		hungSocket.open();
		hungSocket.emit("error", {});
		hungSocket.emit("close", {});
		expect(sockets).toHaveLength(1);
		expect(feed.getState()).toBe("reconnecting");

		// Backoff completes -> second socket opens cleanly.
		nowMs += 1_000;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(sockets).toHaveLength(2);
		const ws2 = sockets[1];
		if (!ws2) throw new Error("expected reconnect socket");
		ws2.open();
		expect(feed.getState()).toBe("live");

		// Unsubscribing while Deribit fetch is in flight aborts cleanly with zero deribit_timeout warning.
		sub1.stop();
		sub2.stop();
		await vi.advanceTimersByTimeAsync(0);
		expect(abortObserved).toBe(true);
		expect(
			logger.warnLines.filter((l) => l.error_code === "deribit_timeout"),
		).toHaveLength(0);
		feed.close();
	});

	it("supports resolveMarket recovery, chunked oversized body rejection, and multi-symbol BTC+ETH streams", async () => {
		vi.useFakeTimers();
		const nowMs = BASE_NOW_MS;
		const sockets: FakeWebSocket[] = [];
		const logger = makeFakeLogger();
		let btcCalls = 0;

		const feed = createBinanceDeribitFairValueFeed({
			enabled: true,
			logger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			deribitPollMs: 60_000,
			resolveMarket: async (cid) =>
				cid === "0xbtc1" ? BTC_DIGITAL_MARKET : null,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn(async (rawUrl: string) => {
				if (rawUrl.includes("currency=BTC")) {
					btcCalls += 1;
					if (btcCalls === 1) {
						// Stream > 2 MiB with no content-length header.
						const chunk = new Uint8Array(1024 * 1024 + 16);
						const stream = new ReadableStream<Uint8Array>({
							start(ctrl) {
								ctrl.enqueue(chunk);
								ctrl.enqueue(chunk);
								ctrl.enqueue(chunk);
								ctrl.close();
							},
						});
						return new Response(stream, { status: 200 });
					}
					return makeJsonResponse(makeDeribitPayload("BTC"));
				}
				return makeJsonResponse(makeDeribitPayload("ETH"));
			}) as unknown as typeof fetch,
		});

		// Recovery via resolveMarket.
		const btcSub = feed.register("0xbtc1", null, () => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(sockets).toHaveLength(1);
		expect(logger.warnLines).toContainEqual(
			expect.objectContaining({
				currency: "BTC",
				error_code: "deribit_response_too_large",
			}),
		);

		// Adding ETH opens combined stream and fetches fresh BTC + ETH surfaces.
		const ethSub = feed.register("0xeth1", ETH_DIGITAL_INVERTED, () => {});
		await vi.advanceTimersByTimeAsync(0);
		const combined = sockets[sockets.length - 1];
		if (!combined) throw new Error("expected combined socket");
		expect(combined.url).toContain("btcusdt@bookTicker/ethusdt@bookTicker");
		combined.open();
		combined.sendTicker("BTCUSDT", "90000", "90010");
		combined.sendTicker("ETHUSDT", "3200", "3202");
		expect(btcSub.current()).not.toBeNull();
		expect(ethSub.current()).not.toBeNull();

		// Stop idempotency and clean shutdown.
		btcSub.stop();
		btcSub.stop();
		ethSub.stop();
		expect(feed.getState()).toBe("disabled");
		feed.close();
	});

	it("backs off on Deribit 429 Retry-After, fails closed on oversized body, and fails closed past expiry", async () => {
		vi.useFakeTimers();
		let nowMs = BASE_NOW_MS;
		const sockets: FakeWebSocket[] = [];
		let callCount = 0;
		const fetchImpl = vi.fn(async () => {
			callCount += 1;
			if (callCount === 1) {
				return makeJsonResponse({ error: "rate_limited" }, 429, {
					"retry-after": "5",
				});
			}
			if (callCount === 2) {
				return new Response("x".repeat(2 * 1024 * 1024 + 16), {
					status: 200,
					headers: { "content-length": String(2 * 1024 * 1024 + 16) },
				});
			}
			return makeJsonResponse(makeDeribitPayload("BTC"));
		});
		const logger = makeFakeLogger();

		const feed = createBinanceDeribitFairValueFeed({
			enabled: true,
			logger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			deribitPollMs: 5_000,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		const sub = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		const ws = sockets[0];
		if (!ws) throw new Error("expected socket");
		ws.open();
		ws.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub.current()).toBeNull();
		expect(logger.warnLines).toContainEqual(
			expect.objectContaining({
				error_code: "deribit_429",
				retry_after_ms: 5_000,
			}),
		);

		// Retry-After backoff fires -> oversized body rejected cleanly.
		nowMs += 5_000;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(sub.current()).toBeNull();
		expect(logger.warnLines).toContainEqual(
			expect.objectContaining({
				error_code: "deribit_response_too_large",
			}),
		);

		// Next poll succeeds -> live fact emitted.
		nowMs += 5_000;
		await vi.advanceTimersByTimeAsync(5_000);
		ws.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub.current()).not.toBeNull();

		// Past market expiry -> fails closed.
		nowMs = EXPIRY_MS;
		expect(sub.current()).toBeNull();
		sub.stop();
		feed.close();
	});

	it("composes Kalshi and Binance/Deribit ports without crosstalk and feeds planV3Intelligent at scale=100 and scale=1000", async () => {
		vi.useFakeTimers();
		const nowMs = BASE_NOW_MS;
		const kalshiFact: MarketMakerExternalFairFact = {
			pStar: 0.54,
			sigmaModel: null,
			observedAtMs: nowMs,
			sourceId: "kalshi_orderbook:orderbook_delta",
		};
		const kalshiStub: MarketMakerExternalFairPort = {
			register(cid) {
				return {
					current: () => (cid === "0xnfl1" ? kalshiFact : null),
					stop: () => {},
				};
			},
		};
		const sockets: FakeWebSocket[] = [];
		const cryptoFeed = createBinanceDeribitFairValueFeed({
			enabled: true,
			logger: makeFakeLogger(),
			now: () => nowMs,
			registerCoalesceMs: 0,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn(async () =>
				makeJsonResponse(makeDeribitPayload("BTC")),
			) as unknown as typeof fetch,
		});

		const composed = composeExternalFairPorts([kalshiStub, cryptoFeed]);
		const nflSub = composed.register("0xnfl1", NFL_MARKET, () => {});
		const btcSub = composed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		const ws = sockets[0];
		if (!ws) throw new Error("expected composed crypto socket");
		ws.open();
		ws.sendTicker("BTCUSDT", "90000", "90010");

		expect(nflSub.current()).toEqual(kalshiFact);
		const btcFact = btcSub.current();
		if (!btcFact) throw new Error("expected BTC fact");
		expect(btcFact.sourceId).toBe(BINANCE_DERIBIT_SOURCE_ID);
		expect(btcFact.pStar).toBeGreaterThan(0.4);
		expect(btcFact.pStar).toBeLessThan(0.6);

		const cfg: MarketMakerV3Config = {
			engineVersion: "v3",
			pairSum: 0.99,
			levels: 1,
			sizeShares: 5,
			maxSpreadCents: 20,
			inventoryCapShares: 15,
			marketCapUsd: 25,
			realizedLegCap: true,
			entryPhase: "always_open_until_expiry",
			maxFeedAgeMs: 1_000,
			gamma: 0.5,
			skewMaxLogit: 0.45,
			queueCostCents: 0,
			adverseFreezeCents: 0,
			sellUnwindEnabled: false,
		};

		for (const tickSize of [0.01, 0.001]) {
			const plan = planV3Intelligent(
				{
					conditionId: "0xbtc1",
					nowMs,
					tokens: [
						{
							tokenId: "yes",
							outcome: "Yes",
							book: {
								bestBid: 0.46,
								bestAsk: 0.54,
								observedAtMs: nowMs,
							},
							metadata: {
								tickSize,
								minOrderShares: 5,
								acceptingOrders: true,
								observedAtMs: nowMs,
							},
						},
						{
							tokenId: "no",
							outcome: "No",
							book: {
								bestBid: 0.46,
								bestAsk: 0.54,
								observedAtMs: nowMs,
							},
							metadata: {
								tickSize,
								minOrderShares: 5,
								acceptingOrders: true,
								observedAtMs: nowMs,
							},
						},
					],
					account: {
						observedAtMs: nowMs,
						holdings: [],
						foreignExposure: [],
					},
					game: null,
					ownOrders: [],
					endDateMs: EXPIRY_MS,
					externalFair: btcFact,
				},
				cfg,
			);
			expect(plan.status).toBe("quoted");
			expect(plan.reason).toBe("quoted_v3_normal");
			expect(plan.diagnostics.sourceId).toBe(BINANCE_DERIBIT_SOURCE_ID);
		}

		// Verify createMarketMakerFactsFeed forwards the composed externalFair fact cleanly.
		const factsFeed = createMarketMakerFactsFeed({
			assignment: {
				assignmentId: "a-crypto",
				billingAccountId: "b-crypto",
				createdByUserId: "u-crypto",
				conditionId: "0xbtc1",
				tokens: [
					{ tokenId: "yes", outcome: "Yes" },
					{ tokenId: "no", outcome: "No" },
				],
				config: cfg,
			},
			books: {
				subscribe: () => () => {},
				current: () => null,
			},
			readMetadata: async () => ({
				tickSize: 0.01,
				minOrderShares: 5,
				acceptingOrders: true,
				observedAtMs: nowMs,
			}),
			readGame: async () => null,
			wallNow: () => nowMs,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			},
			externalFair: {
				port: composed,
				market: BTC_DIGITAL_MARKET,
			},
		});
		expect(factsFeed.current()?.externalFair).toEqual(btcFact);
		factsFeed.stop();

		nflSub.stop();
		btcSub.stop();
		cryptoFeed.close();
	});
});

function makeSynthetic5mKlines(
	endMs: number,
	hours: number,
	basePrice = 90_000,
): unknown[][] {
	const barMs = 5 * 60_000;
	const count = hours * 12;
	const endAligned = Math.floor(endMs / barMs) * barMs;
	const start = endAligned - count * barMs;
	const rows: unknown[][] = [];
	for (let i = 0; i < count; i += 1) {
		const openMs = start + i * barMs;
		const closeMs = openMs + barMs - 1;
		const wave =
			((i % 2 === 0 ? 1 : -1) * (120 + (i % 7) * 18) +
				(Math.floor(i / 12) % 24) * 12) *
			(basePrice / 90_000);
		const close = basePrice + wave;
		rows.push([
			openMs,
			String(close),
			String(close + 40),
			String(close - 40),
			String(close),
			"10.0",
			closeMs,
		]);
	}
	return rows;
}

function makeRichDeribitPayload(
	currency: "BTC" | "ETH",
	baseNowMs: number,
	opts?: { readonly ivOffsetPct?: number },
) {
	const fwd = currency === "BTC" ? 90_000 : 3_200;
	const strikes =
		currency === "BTC"
			? [80_000, 84_000, 87_000, 90_000, 93_000, 96_000, 100_000]
			: [2_800, 2_950, 3_075, 3_200, 3_325, 3_450, 3_600];
	const ivOff = opts?.ivOffsetPct ?? 0;
	const result = [];
	for (const exp of ["31DEC26", "2JAN27"] as const) {
		const baseIv = (exp === "31DEC26" ? 56 : 60) + ivOff;
		for (const strike of strikes) {
			const cp = strike < fwd ? "P" : "C";
			const dist = Math.abs(Math.log(strike / fwd));
			const markIv = baseIv + dist * 60;
			result.push({
				instrument_name: `${currency}-${exp}-${strike}-${cp}`,
				underlying_price: fwd,
				mark_iv: markIv,
				creation_timestamp: baseNowMs,
			});
		}
	}
	return { result };
}

describe("BinanceDeribitFairValueFeed opt-in rv_svi_total_var_ensemble mode", () => {
	it("keeps zero runtime imports from @/features, @/app, or @/core in adapter source", () => {
		const adapterPath = path.resolve(
			process.cwd(),
			"src/adapters/server/market-data/binance-deribit-fair-value-feed.ts",
		);
		const src = readFileSync(adapterPath, "utf8");
		const runtimeImportRe =
			/^\s*import\s+(?!type\b)(?:[^"']*\s+from\s+)?["']@\/(?:features|app|core)(?:\/|["'])/gm;
		expect(src.match(runtimeImportRe) ?? []).toEqual([]);
	});

	it("keeps default bs_iv mode free of klines calls and fails closed without ensembleEvaluator", async () => {
		vi.useFakeTimers();
		const logger = makeFakeLogger();
		const fetchUrls: string[] = [];
		const sockets: FakeWebSocket[] = [];
		const bsFeed = createBinanceDeribitFairValueFeed({
			enabled: true,
			logger,
			now: () => BASE_NOW_MS,
			random: () => 0,
			registerCoalesceMs: 0,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn(async (rawUrl: string) => {
				fetchUrls.push(rawUrl);
				return makeJsonResponse(makeRichDeribitPayload("BTC", BASE_NOW_MS));
			}) as unknown as typeof fetch,
		});
		const sub = bsFeed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(fetchUrls.some((u) => u.includes("/api/v3/klines"))).toBe(false);
		expect(fetchUrls.some((u) => u.includes("deribit.com"))).toBe(true);
		sub.stop();
		bsFeed.close();

		const missingLogger = makeFakeLogger();
		const wsFactory = vi.fn(() => new FakeWebSocket("wss://unused"));
		const fetchSpy = vi.fn();
		const misconfigured = createBinanceDeribitFairValueFeed({
			enabled: true,
			pricingMode: "rv_svi_total_var_ensemble",
			logger: missingLogger,
			webSocketFactory: wsFactory,
			fetchImpl: fetchSpy as unknown as typeof fetch,
		});
		expect(misconfigured.getState()).toBe("disabled");
		expect(missingLogger.infoLines).toEqual([
			expect.objectContaining({
				state: "disabled",
				pricing_mode: "rv_svi_total_var_ensemble",
				error_code: "missing_ensemble_evaluator",
			}),
		]);
		expect(wsFactory).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
		misconfigured.close();
	});

	it("matches evaluate-fair-value-models rv_svi_total_var_ensemble parity (< 1e-12) and quotes v3 at scale=100 and scale=1000", async () => {
		vi.useFakeTimers();
		const nowMs = BASE_NOW_MS;
		const klinesRaw = makeSynthetic5mKlines(nowMs, 48, 90_000);
		const deribitRaw = makeRichDeribitPayload("BTC", nowMs);
		const sockets: FakeWebSocket[] = [];
		const logger = makeFakeLogger();
		const fetchImpl = vi.fn(async (rawUrl: string) => {
			if (rawUrl.includes("/api/v3/klines")) {
				return makeJsonResponse(klinesRaw);
			}
			if (rawUrl.includes("get_book_summary_by_currency")) {
				return makeJsonResponse(deribitRaw);
			}
			return new Response("not found", { status: 404 });
		});

		const feed = createBinanceDeribitFairValueFeed({
			enabled: true,
			pricingMode: "rv_svi_total_var_ensemble",
			ensembleEvaluator: createCryptoRvSviEnsembleEvaluator(),
			logger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			rvLookbackDays: 2,
			maxIvAgeMs: 180_000,
			maxRvAgeMs: 1_800_000,
			wsIdleTimeoutMs: 15_000,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: fetchImpl as unknown as typeof fetch,
		});

		const sub = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		const ws = sockets[0];
		if (!ws) throw new Error("expected socket");
		ws.open();
		ws.sendTicker("BTCUSDT", "90495", "90505");

		const fact = sub.current();
		if (!fact) throw new Error("expected ensemble fact");
		expect(fact.sourceId).toBe(BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID);
		expect(fact.sigmaModel).toBeNull();
		expect(fact.observedAtMs).toBe(nowMs);

		// Independent step-by-step parity matching evaluate-fair-value-models.ts.
		const spot = 90_500;
		const msPerYear = 365 * 86_400_000;
		const hourMs = 3_600_000;
		const parsedKlines = parseBinance5mKlinesResponse(klinesRaw, nowMs);
		if (!parsedKlines) throw new Error("expected parsed klines");
		const hourlyRv = aggregateKlinesToHourlyRv(parsedKlines).filter(
			(h) => h.hourStartMs + hourMs <= nowMs,
		);
		const slice7d = hourlyRv.slice(-168);
		const slice24h = slice7d.slice(-24);
		const sigma7d = computeRealizedVolFromHourlyRv(slice7d);
		const sigma24h = computeRealizedVolFromHourlyRv(slice24h);
		if (sigma7d === null || sigma24h === null) {
			throw new Error("expected RV sigmas");
		}
		const diurnalProfile = buildCausalDiurnalVarianceProfile(
			hourlyRv.map((h) => ({
				hourStartMs: h.hourStartMs,
				variance: h.rvSumSq,
			})),
			nowMs,
		);
		const diurnalMult = computeDiurnalVarianceMultiplier(
			nowMs,
			EXPIRY_MS,
			diurnalProfile,
		);
		const rvObsMs = Math.min(
			parsedKlines[parsedKlines.length - 1]?.closeMs ?? nowMs,
			nowMs,
		);
		const rvEst = evaluateCryptoDistributionFairValue(
			{
				contractKind: "digital_above",
				direction: "above",
				strike: 90_000,
				spot,
				spotObservedAtMs: nowMs,
				sigmaShortAnn: sigma24h,
				sigmaLongAnn: sigma7d,
				sigmaObservedAtMs: rvObsMs,
				expiryAtMs: EXPIRY_MS,
				asOfMs: nowMs,
				diurnalVarianceMultiplier: diurnalMult,
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				maxSpotAgeMs: 15_000,
				maxSigmaAgeMs: 1_800_000,
				maxSviAgeMs: 180_000,
			},
		);
		if (!rvEst.ok || rvEst.sigmaLogit === null) {
			throw new Error("expected rvEst");
		}
		const rvW = rvEst.sigmaLogit * rvEst.sigmaLogit;
		const surface = parseDeribitOptionSurface(deribitRaw, "BTC", nowMs);
		if (!surface) throw new Error("expected parsed surface");
		const fitted = surface.slices.map((s) => {
			const tYears = (s.expiryMs - nowMs) / msPerYear;
			const pts = s.points.map((p) => ({
				k: Math.log(p.strike / s.forward),
				w: p.iv * p.iv * tYears,
			}));
			const fit = fitRawSviSlice(pts, tYears);
			if (!fit) throw new Error(`expected fit for ${s.expiry}`);
			return {
				expiryMs: s.expiryMs,
				forward: s.forward,
				tYears,
				observedAtMs: nowMs,
				svi: fit.params,
			};
		});
		const lower = fitted[0];
		const upper = fitted[1];
		if (!lower || !upper) throw new Error("expected bracketing slices");
		const alpha = computeDiurnalVarianceFraction(
			nowMs,
			lower.expiryMs,
			EXPIRY_MS,
			upper.expiryMs,
			diurnalProfile,
		);
		const bEst = evaluateCryptoDistributionFairValue(
			{
				contractKind: "digital_above",
				direction: "above",
				strike: 90_000,
				spot,
				spotObservedAtMs: nowMs,
				sigmaShortAnn: sigma24h,
				sigmaLongAnn: sigma7d,
				sigmaObservedAtMs: rvObsMs,
				expiryAtMs: EXPIRY_MS,
				asOfMs: nowMs,
				sviBracketingSlices: {
					lower: {
						...lower.svi,
						forward: lower.forward,
						tYears: lower.tYears,
						observedAtMs: nowMs,
					},
					upper: {
						...upper.svi,
						forward: upper.forward,
						tYears: upper.tYears,
						observedAtMs: nowMs,
					},
					varianceFraction: alpha,
					targetForward: spot,
				},
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				maxSpotAgeMs: 15_000,
				maxSigmaAgeMs: 1_800_000,
				maxSviAgeMs: 180_000,
			},
		);
		if (!bEst.ok) throw new Error("expected bEst");
		const sviW =
			typeof bEst.diagnostics.totalVariance === "number"
				? bEst.diagnostics.totalVariance
				: (bEst.sigmaLogit as number) ** 2;
		const wBlend = blendTotalVariance(
			rvW,
			sviW,
			DEFAULT_CRYPTO_RV_SVI_ENSEMBLE_WEIGHT,
		);
		if (wBlend === null) throw new Error("expected wBlend");
		const rawTYears = (EXPIRY_MS - nowMs) / msPerYear;
		const sigmaBlend = Math.sqrt(wBlend / rawTYears);
		const refEst = evaluateCryptoDistributionFairValue(
			{
				contractKind: "digital_above",
				direction: "above",
				strike: 90_000,
				spot,
				spotObservedAtMs: nowMs,
				sigmaShortAnn: sigmaBlend,
				sigmaLongAnn: sigmaBlend,
				sigmaObservedAtMs: rvObsMs,
				expiryAtMs: EXPIRY_MS,
				asOfMs: nowMs,
				diurnalVarianceMultiplier: 1,
			},
			{
				...cryptoDistributionFairValueModel.defaultParams,
				maxSpotAgeMs: 15_000,
				maxSigmaAgeMs: 1_800_000,
				maxSviAgeMs: 180_000,
			},
		);
		if (!refEst.ok) throw new Error("expected refEst");
		const expectedPStar = Math.min(1 - 1e-4, Math.max(1e-4, refEst.pStar));
		expect(Math.abs(fact.pStar - expectedPStar)).toBeLessThan(1e-12);

		const cfg: MarketMakerV3Config = {
			engineVersion: "v3",
			pairSum: 0.99,
			levels: 1,
			sizeShares: 5,
			maxSpreadCents: 20,
			inventoryCapShares: 15,
			marketCapUsd: 25,
			realizedLegCap: true,
			entryPhase: "always_open_until_expiry",
			maxFeedAgeMs: 1_000,
			gamma: 0.5,
			skewMaxLogit: 0.45,
			queueCostCents: 0,
			adverseFreezeCents: 0,
			sellUnwindEnabled: false,
		};
		for (const tickSize of [0.01, 0.001]) {
			const plan = planV3Intelligent(
				{
					conditionId: "0xbtc1",
					nowMs,
					tokens: [
						{
							tokenId: "yes",
							outcome: "Yes",
							book: { bestBid: 0.46, bestAsk: 0.54, observedAtMs: nowMs },
							metadata: {
								tickSize,
								minOrderShares: 5,
								acceptingOrders: true,
								observedAtMs: nowMs,
							},
						},
						{
							tokenId: "no",
							outcome: "No",
							book: { bestBid: 0.46, bestAsk: 0.54, observedAtMs: nowMs },
							metadata: {
								tickSize,
								minOrderShares: 5,
								acceptingOrders: true,
								observedAtMs: nowMs,
							},
						},
					],
					account: { observedAtMs: nowMs, holdings: [], foreignExposure: [] },
					game: null,
					ownOrders: [],
					endDateMs: EXPIRY_MS,
					externalFair: fact,
				},
				cfg,
			);
			expect(plan.status).toBe("quoted");
			expect(plan.diagnostics.sourceId).toBe(
				BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
			);
		}
		sub.stop();
		expect(feed.getState()).toBe("disabled");
		expect(sockets.every((s) => s.closed)).toBe(true);
		feed.close();
	});

	it("fails closed in ensemble mode on missing/thin/stale Deribit SVI, missing/short/HTTP-err/stale klines, WS close, and aborts cleanly", async () => {
		vi.useFakeTimers();
		let nowMs = BASE_NOW_MS;
		const sockets: FakeWebSocket[] = [];
		const logger = makeFakeLogger();
		let klinesResp: () => Response = () => makeJsonResponse([], 500);
		let deribitResp: () => Response = () =>
			makeJsonResponse(makeRichDeribitPayload("BTC", nowMs));

		const feed = createBinanceDeribitFairValueFeed({
			enabled: true,
			pricingMode: "rv_svi_total_var_ensemble",
			ensembleEvaluator: createCryptoRvSviEnsembleEvaluator(),
			logger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			rvLookbackDays: 2,
			deribitPollMs: 10_000,
			binanceKlinesPollMs: 10_000,
			maxIvAgeMs: 20_000,
			maxRvAgeMs: 60_000,
			wsIdleTimeoutMs: 15_000,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn(async (rawUrl: string) => {
				if (rawUrl.includes("/api/v3/klines")) return klinesResp();
				return deribitResp();
			}) as unknown as typeof fetch,
		});

		const sub = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		const ws = sockets[0];
		if (!ws) throw new Error("expected socket");
		ws.open();
		ws.sendTicker("BTCUSDT", "90000", "90010");
		// Binance klines 500 -> fail closed.
		expect(sub.current()).toBeNull();
		expect(logger.warnLines).toContainEqual(
			expect.objectContaining({ error_code: "binance_klines_http_500" }),
		);

		// Short klines (< 13h) -> fail closed.
		klinesResp = () => makeJsonResponse(makeSynthetic5mKlines(nowMs, 6));
		nowMs += 10_000;
		await vi.advanceTimersByTimeAsync(10_000);
		ws.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub.current()).toBeNull();

		// Valid klines + thin Deribit (< 5 strikes) -> fail closed.
		klinesResp = () => makeJsonResponse(makeSynthetic5mKlines(nowMs, 48));
		deribitResp = () =>
			makeJsonResponse({
				result: [
					{
						instrument_name: "BTC-31DEC26-90000-C",
						underlying_price: 90_000,
						mark_iv: 60,
						creation_timestamp: nowMs,
					},
				],
			});
		nowMs += 10_000;
		await vi.advanceTimersByTimeAsync(10_000);
		ws.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub.current()).toBeNull();
		expect(logger.warnLines).toContainEqual(
			expect.objectContaining({ error_code: "deribit_svi_fit_unavailable" }),
		);

		// Valid klines + valid Deribit -> live fact emitted.
		deribitResp = () => makeJsonResponse(makeRichDeribitPayload("BTC", nowMs));
		nowMs += 10_000;
		await vi.advanceTimersByTimeAsync(10_000);
		ws.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub.current()?.sourceId).toBe(
			BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
		);

		// Stale Deribit SVI (> maxIvAgeMs) with fresh WS tick -> fail closed.
		deribitResp = () => makeJsonResponse({}, 500);
		nowMs += 25_000;
		ws.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub.current()).toBeNull();

		// Restore Deribit, then test WS close fails closed.
		deribitResp = () => makeJsonResponse(makeRichDeribitPayload("BTC", nowMs));
		await vi.advanceTimersByTimeAsync(10_000);
		ws.sendTicker("BTCUSDT", "90000", "90010");
		ws.emit("close", {});
		expect(sub.current()).toBeNull();

		// Past expiry -> fail closed.
		nowMs = EXPIRY_MS;
		expect(sub.current()).toBeNull();

		// Unsubscribing closes everything cleanly.
		sub.stop();
		expect(feed.getState()).toBe("disabled");
		feed.close();
	});

	it("aborts in-flight Binance klines on unsubscribe without logging timeout warnings", async () => {
		vi.useFakeTimers();
		let klinesAborted = false;
		const logger = makeFakeLogger();
		const feed = createBinanceDeribitFairValueFeed({
			enabled: true,
			pricingMode: "rv_svi_total_var_ensemble",
			ensembleEvaluator: createCryptoRvSviEnsembleEvaluator(),
			logger,
			now: () => BASE_NOW_MS,
			random: () => 0,
			registerCoalesceMs: 0,
			rvLookbackDays: 2,
			webSocketFactory: (url) => new FakeWebSocket(url),
			fetchImpl: vi.fn((rawUrl: string, init?: RequestInit) => {
				if (rawUrl.includes("/api/v3/klines")) {
					return new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							klinesAborted = true;
							const err = new Error("aborted");
							err.name = "AbortError";
							reject(err);
						});
					});
				}
				return Promise.resolve(
					makeJsonResponse(makeRichDeribitPayload("BTC", BASE_NOW_MS)),
				);
			}) as unknown as typeof fetch,
		});
		const sub = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		sub.stop();
		await vi.advanceTimersByTimeAsync(0);
		expect(klinesAborted).toBe(true);
		expect(
			logger.warnLines.filter((l) => l.error_code === "binance_klines_timeout"),
		).toHaveLength(0);
		feed.close();
	});

	it("handles klines 429 (60s cap) and 418 (binance_klines_418, Retry-After 120s honored & 999999s capped to 600s)", async () => {
		vi.useFakeTimers();
		let nowMs = BASE_NOW_MS;
		const runCase = async (status: number, retryAfter: string) => {
			const logger = makeFakeLogger();
			let calls = 0;
			const feed = createBinanceDeribitFairValueFeed({
				enabled: true,
				pricingMode: "rv_svi_total_var_ensemble",
				ensembleEvaluator: createCryptoRvSviEnsembleEvaluator(),
				logger,
				now: () => nowMs,
				random: () => 0,
				registerCoalesceMs: 0,
				rvLookbackDays: 2,
				webSocketFactory: (url) => new FakeWebSocket(url),
				fetchImpl: vi.fn(async (rawUrl: string) => {
					if (rawUrl.includes("/api/v3/klines")) {
						calls += 1;
						return new Response("limited", {
							status,
							headers: { "retry-after": retryAfter },
						});
					}
					return makeJsonResponse(makeRichDeribitPayload("BTC", nowMs));
				}) as unknown as typeof fetch,
			});
			const sub = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
			await vi.advanceTimersByTimeAsync(0);
			const log = logger.warnLines.find(
				(l) =>
					l.error_code ===
					(status === 418 ? "binance_klines_418" : "binance_klines_429"),
			);
			expect(log).toBeDefined();
			expect(calls).toBe(1);
			return { feed, sub, log, getCalls: () => calls };
		};

		const c429 = await runCase(429, "120");
		expect(c429.log?.retry_after_ms).toBe(60_000);
		c429.sub.stop();
		c429.feed.close();

		const c418Exact = await runCase(418, "120");
		expect(c418Exact.log?.retry_after_ms).toBe(120_000);
		nowMs += 119_000;
		await vi.advanceTimersByTimeAsync(119_000);
		expect(c418Exact.getCalls()).toBe(1);
		nowMs += 1_000;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(c418Exact.getCalls()).toBe(2);
		c418Exact.sub.stop();
		c418Exact.feed.close();

		const c418Cap = await runCase(418, "999999");
		expect(c418Cap.log?.retry_after_ms).toBe(600_000);
		c418Cap.sub.stop();
		c418Cap.feed.close();
	});

	it("fails closed on >2 MiB klines response and stale RV", async () => {
		vi.useFakeTimers();
		let nowMs = BASE_NOW_MS;
		const oversizedLogger = makeFakeLogger();
		const oversizedFeed = createBinanceDeribitFairValueFeed({
			enabled: true,
			pricingMode: "rv_svi_total_var_ensemble",
			ensembleEvaluator: createCryptoRvSviEnsembleEvaluator(),
			logger: oversizedLogger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			rvLookbackDays: 2,
			webSocketFactory: (url) => new FakeWebSocket(url),
			fetchImpl: vi.fn(async (rawUrl: string) => {
				if (rawUrl.includes("/api/v3/klines")) {
					return new Response("x", {
						status: 200,
						headers: {
							"content-type": "application/json",
							"content-length": String(2 * 1024 * 1024 + 10),
						},
					});
				}
				return makeJsonResponse(makeRichDeribitPayload("BTC", nowMs));
			}) as unknown as typeof fetch,
		});
		const oversizedSub = oversizedFeed.register(
			"0xbtc1",
			BTC_DIGITAL_MARKET,
			() => {},
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(
			oversizedLogger.warnLines.some(
				(l) => l.error_code === "binance_klines_response_too_large",
			),
		).toBe(true);
		expect(oversizedSub.current()).toBeNull();
		oversizedSub.stop();
		oversizedFeed.close();

		const sockets: FakeWebSocket[] = [];
		let failKlines = false;
		const staleFeed = createBinanceDeribitFairValueFeed({
			enabled: true,
			pricingMode: "rv_svi_total_var_ensemble",
			ensembleEvaluator: createCryptoRvSviEnsembleEvaluator(),
			logger: makeFakeLogger(),
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			rvLookbackDays: 2,
			maxIvAgeMs: 180_000,
			maxRvAgeMs: 20_000,
			binanceKlinesPollMs: 300_000,
			deribitPollMs: 5_000,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn(async (rawUrl: string) => {
				if (rawUrl.includes("/api/v3/klines")) {
					return failKlines
						? new Response("err", { status: 500 })
						: makeJsonResponse(makeSynthetic5mKlines(nowMs, 48, 90_000));
				}
				return makeJsonResponse(makeRichDeribitPayload("BTC", nowMs));
			}) as unknown as typeof fetch,
		});
		const staleSub = staleFeed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		const ws = sockets[0];
		if (!ws) throw new Error("expected socket");
		ws.open();
		ws.sendTicker("BTCUSDT", "90000", "90010");
		expect(staleSub.current()?.sourceId).toBe(
			BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
		);

		failKlines = true;
		nowMs += 25_000;
		ws.sendTicker("BTCUSDT", "90000", "90010");
		expect(staleSub.current()).toBeNull();
		staleSub.stop();
		staleFeed.close();
	});

	it("clears surface/SVI caches on stopAllTransport and guards rapid resubscribe-during-abort races", async () => {
		vi.useFakeTimers();
		const nowMs = BASE_NOW_MS;
		const sockets: FakeWebSocket[] = [];
		let deribitCalls = 0;
		let klinesCalls = 0;
		let dropDeribit = false;
		let holdFirstStaleKlines: ((r: Response) => void) | null = null;
		let holdFirstStaleDeribit: ((r: Response) => void) | null = null;
		let holdMode = false;
		const logger = makeFakeLogger();

		const feed = createBinanceDeribitFairValueFeed({
			enabled: true,
			pricingMode: "rv_svi_total_var_ensemble",
			ensembleEvaluator: createCryptoRvSviEnsembleEvaluator(),
			logger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			rvLookbackDays: 2,
			deribitPollMs: 60_000,
			binanceKlinesPollMs: 60_000,
			webSocketFactory: (url) => {
				const ws = new FakeWebSocket(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn((rawUrl: string) => {
				if (rawUrl.includes("/api/v3/klines")) {
					klinesCalls += 1;
					if (holdMode && holdFirstStaleKlines === null) {
						return new Promise<Response>((resolve) => {
							holdFirstStaleKlines = resolve;
						});
					}
					return Promise.resolve(
						makeJsonResponse(makeSynthetic5mKlines(nowMs, 48, 90_000)),
					);
				}
				deribitCalls += 1;
				if (holdMode && holdFirstStaleDeribit === null) {
					return new Promise<Response>((resolve) => {
						holdFirstStaleDeribit = resolve;
					});
				}
				if (dropDeribit) {
					return Promise.resolve(new Response("down", { status: 503 }));
				}
				return Promise.resolve(
					makeJsonResponse(makeRichDeribitPayload("BTC", nowMs)),
				);
			}) as unknown as typeof fetch,
		});

		const sub1 = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		const ws1 = sockets[0];
		if (!ws1) throw new Error("expected first socket");
		ws1.open();
		ws1.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub1.current()?.sourceId).toBe(
			BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
		);

		// Unsubscribe clears cached surface/SVI -> resubscribe with failing Deribit stays null.
		sub1.stop();
		dropDeribit = true;
		const sub2 = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		const ws2 = sockets[1];
		if (!ws2) throw new Error("expected second socket");
		ws2.open();
		ws2.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub2.current()).toBeNull();
		sub2.stop();

		// Rapid unsubscribe -> resubscribe while stale fetches ignore abort and return 418/500 later.
		dropDeribit = false;
		holdMode = true;
		const prevDeribitCalls = deribitCalls;
		const prevKlinesCalls = klinesCalls;
		const sub3 = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(holdFirstStaleDeribit).not.toBeNull();
		expect(holdFirstStaleKlines).not.toBeNull();

		sub3.stop();
		const sub4 = feed.register("0xbtc1", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		// Resolve stale generation fetches with 418 / 503; must neither backoff nor block fresh gen polls.
		holdFirstStaleDeribit?.(
			new Response("stale", { status: 429, headers: { "retry-after": "60" } }),
		);
		holdFirstStaleKlines?.(
			new Response("stale", { status: 418, headers: { "retry-after": "600" } }),
		);
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(0);

		expect(deribitCalls).toBeGreaterThanOrEqual(prevDeribitCalls + 2);
		expect(klinesCalls).toBeGreaterThanOrEqual(prevKlinesCalls + 2);
		expect(
			logger.warnLines.filter((l) => l.error_code === "binance_klines_418"),
		).toHaveLength(0);
		const ws4 = sockets[sockets.length - 1];
		if (!ws4) throw new Error("expected fourth socket");
		ws4.open();
		ws4.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub4.current()?.sourceId).toBe(
			BINANCE_DERIBIT_RV_SVI_ENSEMBLE_SOURCE_ID,
		);
		sub4.stop();
		feed.close();
	});
});
