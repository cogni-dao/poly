// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	BINANCE_DERIBIT_SOURCE_ID,
	CRYPTO_FAIR_BARRIER_DRIFTED_BGK_SOURCE_ID,
	CRYPTO_FAIR_FORWARD_FUNDING_VRP_SOURCE_ID,
	CRYPTO_FAIR_FORWARD_VRP_SOURCE_ID,
	parseBinancePremiumIndexSnapshot,
	parseCryptoBarrierMarket,
	parseCryptoFairMarket,
	parseDeribitFuturesBookSummary,
} from "@/adapters/server/market-data/crypto-digital-market-parser";
import {
	type CryptoFairWsLike,
	createCryptoFairValueFeed,
} from "@/adapters/server/market-data/crypto-fair-value-feed";
import type { MarketMakerExternalFairMarketInfo } from "@/features/algorithms/market-maker/runtime";
import {
	aggregateKlinesToHourlyRv,
	buildCausalDiurnalVarianceProfile,
	CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS,
	CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
	createCryptoRvSviEnsembleEvaluator,
	DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
	evaluateCryptoBarrierRvSviEnsemble,
	evaluateCryptoRvSviTotalVarEnsemble,
	fitRawSviSlice,
} from "@/features/fair-value";

const BASE_NOW_MS = Date.parse("2026-12-30T04:00:00Z");
const EXPIRY_ISO = "2026-12-31T17:00:00Z";
const EXPIRY_MS = Date.parse(EXPIRY_ISO);
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MS_PER_YEAR = 365 * DAY_MS;

const BTC_DIGITAL_MARKET: MarketMakerExternalFairMarketInfo = {
	conditionId: "0xbtc-dig",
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

const BTC_BARRIER_MARKET: MarketMakerExternalFairMarketInfo = {
	conditionId: "0xbtc-bar",
	eventSlug: "what-price-will-bitcoin-hit-in-december",
	marketSlug: "will-bitcoin-reach-94000-on-december-31",
	seriesSlug: "btc-barrier",
	eventTitle: "What price will Bitcoin hit?",
	marketTitle: "Will Bitcoin reach $94,000 on December 31?",
	sportsMarketType: null,
	outcomes: ["Yes", "No"],
	gameStartMs: null,
	endDate: EXPIRY_ISO,
};

function makeLogger() {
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

class FakeWs implements CryptoFairWsLike {
	readonly url: string;
	closed = false;
	private readonly listeners = new Map<string, Set<(e: unknown) => void>>();

	constructor(url: string) {
		this.url = url;
	}

	addEventListener(
		type: "open" | "message" | "error" | "close",
		listener: (event: unknown) => void,
	): void {
		const set = this.listeners.get(type) ?? new Set();
		set.add(listener);
		this.listeners.set(type, set);
	}

	removeEventListener(
		type: "open" | "message" | "error" | "close",
		listener: (event: unknown) => void,
	): void {
		this.listeners.get(type)?.delete(listener);
	}

	emit(type: "open" | "message" | "error" | "close", event: unknown = {}) {
		for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
	}

	open() {
		this.emit("open", {});
	}

	sendTicker(
		symbol: "BTCUSDT" | "ETHUSDT",
		bid: string,
		ask: string,
		bidQty = "2.0",
		askQty = "2.0",
	) {
		this.emit("message", {
			data: JSON.stringify({
				stream: `${symbol.toLowerCase()}@bookTicker`,
				data: { s: symbol, b: bid, a: ask, B: bidQty, A: askQty },
			}),
		});
	}

	close() {
		this.closed = true;
	}
}

function makeJsonResponse(
	body: unknown,
	status = 200,
	headers?: Record<string, string>,
) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...(headers ?? {}) },
	});
}

function makeSynthetic5mKlines(endMs: number, hours = 48, basePrice = 90_000) {
	const barMs = 5 * 60_000;
	const count = hours * 12;
	return Array.from({ length: count }, (_, i) => {
		const openMs = endMs - (count - i) * barMs;
		const closeMs = openMs + barMs - 1;
		const close = basePrice + (i % 2 === 0 ? 110 : -90) + (i % 12) * 5;
		return [
			openMs,
			String(close),
			String(close + 10),
			String(close - 10),
			String(close),
			"1",
			closeMs,
		];
	});
}

function makeRichDeribitOptions(currency: "BTC" | "ETH", nowMs: number) {
	const fwd = currency === "BTC" ? 90_000 : 3_200;
	const expiries = ["31DEC26", "2JAN27", "5JAN27"];
	const mults = [0.88, 0.94, 0.98, 1.0, 1.02, 1.06, 1.12];
	const result: Record<string, unknown>[] = [];
	for (let eIdx = 0; eIdx < expiries.length; eIdx += 1) {
		const exp = expiries[eIdx];
		for (const m of mults) {
			const strike = Math.round((fwd * m) / 100) * 100;
			const lm = Math.log(strike / fwd);
			const markIv = (0.55 + eIdx * 0.03 - 0.1 * lm + 0.35 * lm * lm) * 100;
			result.push({
				instrument_name: `${currency}-${exp}-${strike}-${strike < fwd ? "P" : "C"}`,
				underlying_price: fwd,
				mark_iv: markIv,
				creation_timestamp: nowMs - 1_000,
			});
		}
	}
	return { result };
}

function makeDeribitFutures(currency: "BTC" | "ETH", nowMs: number) {
	const idx = currency === "BTC" ? 90_000 : 3_200;
	return {
		result: [
			{
				instrument_name: `${currency}-PERPETUAL`,
				mark_price: idx * 1.0005,
				underlying_price: idx,
				funding_8h: 0.00004,
				creation_timestamp: nowMs - 2_000,
			},
			{
				instrument_name: `${currency}-26MAR27`,
				mark_price: idx * 1.02,
				underlying_price: idx,
				creation_timestamp: nowMs - 2_000,
			},
		],
	};
}

function makeBinancePremium(symbol: "BTCUSDT" | "ETHUSDT", nowMs: number) {
	const idx = symbol === "BTCUSDT" ? 90_000 : 3_200;
	return {
		symbol,
		markPrice: String(idx * 1.0003),
		indexPrice: String(idx),
		lastFundingRate: "0.00006",
		time: nowMs - 1_500,
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("crypto-fair-value-feed hexagonal boundary & pure parsers", () => {
	it("enforces zero runtime feature/app/core imports in adapter and zero imports in parser", () => {
		const adapterSrc = readFileSync(
			path.resolve(
				process.cwd(),
				"src/adapters/server/market-data/crypto-fair-value-feed.ts",
			),
			"utf8",
		);
		const runtimeImportRe =
			/^\s*import\s+(?!type\b)(?:[^"']*\s+from\s+)?["']@\/(?:features|app|core)(?:\/|["'])/gm;
		expect(adapterSrc.match(runtimeImportRe) ?? []).toEqual([]);

		const parserSrc = readFileSync(
			path.resolve(
				process.cwd(),
				"src/adapters/server/market-data/crypto-digital-market-parser.ts",
			),
			"utf8",
		);
		expect(parserSrc.match(/^\s*import\s+/gm) ?? []).toEqual([]);
	});

	it("parses barrier markets and carry snapshots with strict exclusions and causal clamping", () => {
		expect(parseCryptoBarrierMarket(BTC_BARRIER_MARKET)).toEqual({
			contractKind: "one_touch_barrier",
			conditionId: "0xbtc-bar",
			symbol: "BTCUSDT",
			currency: "BTC",
			barrier: 94_000,
			touchDir: "up",
			inverted: false,
			expiryAtMs: EXPIRY_MS,
		});
		expect(
			parseCryptoBarrierMarket({
				...BTC_BARRIER_MARKET,
				marketTitle: "Will Ethereum dip to $2.8k in December?",
				outcomes: ["No", "Yes"],
			}),
		).toMatchObject({
			symbol: "ETHUSDT",
			barrier: 2_800,
			touchDir: "down",
			inverted: true,
		});
		expect(
			parseCryptoBarrierMarket({
				...BTC_BARRIER_MARKET,
				marketTitle: "What price will Bitcoin hit?",
				groupItemTitle: "↓ $82k",
			}),
		).toMatchObject({ barrier: 82_000, touchDir: "down" });
		expect(
			parseCryptoBarrierMarket({
				...BTC_BARRIER_MARKET,
				marketTitle: "Will Bitcoin vs Ethereum reach 5%?",
			}),
		).toBeNull();
		expect(
			parseCryptoBarrierMarket({
				...BTC_BARRIER_MARKET,
				marketTitle: "Bitcoin 15m touch $92,000?",
			}),
		).toBeNull();

		// ABSENT_IS_OLD: parseCryptoFairMarket rejects barriers unless allowBarriers: true.
		expect(parseCryptoFairMarket(BTC_BARRIER_MARKET)).toBeNull();
		expect(
			parseCryptoFairMarket(BTC_BARRIER_MARKET, { allowBarriers: true })
				?.contractKind,
		).toBe("one_touch_barrier");

		// Deribit futures carry parser (clamps future creation_timestamp <= receiptAtMs & extreme carry).
		const dbCarry = parseDeribitFuturesBookSummary(
			{
				result: [
					{
						instrument_name: "BTC-PERPETUAL",
						mark_price: 90_045,
						underlying_price: 90_000,
						funding_8h: 0.01,
						creation_timestamp: BASE_NOW_MS + 60_000,
					},
					{
						instrument_name: "BTC-26MAR27",
						mark_price: 91_800,
						underlying_price: 90_000,
						creation_timestamp: BASE_NOW_MS - 3_000,
					},
					{
						// Too close (< 7d) -> ignored.
						instrument_name: "BTC-2JAN27",
						mark_price: 95_000,
						underlying_price: 90_000,
						creation_timestamp: BASE_NOW_MS - 1_000,
					},
				],
			},
			"BTC",
			BASE_NOW_MS,
		);
		expect(dbCarry).not.toBeNull();
		expect(dbCarry?.observedAtMs).toBe(BASE_NOW_MS - 3_000);
		expect(dbCarry?.deribitFundingAnn).toBe(2.0); // clamped
		expect(dbCarry?.datedCarryAnn).toBeGreaterThan(0);

		const bnCarry = parseBinancePremiumIndexSnapshot(
			{
				symbol: "BTCUSDT",
				markPrice: "90090",
				indexPrice: "90000",
				lastFundingRate: "0.0001",
				time: BASE_NOW_MS + 10_000,
			},
			"BTCUSDT",
			BASE_NOW_MS,
		);
		expect(bnCarry?.observedAtMs).toBe(BASE_NOW_MS);
		expect(bnCarry?.binanceFundingAnn).toBeCloseTo(0.0001 * 3 * 365, 12);
		expect(bnCarry?.binancePerpBasis).toBeCloseTo(
			Math.log(90_090 / 90_000),
			12,
		);
		expect(
			parseBinancePremiumIndexSnapshot(
				{ symbol: "ETHUSDT", lastFundingRate: "0.0001" },
				"BTCUSDT",
				BASE_NOW_MS,
			),
		).toBeNull();
	});
});

describe("createCryptoFairValueFeed opt-in parity, fail-closed, and hardening", () => {
	it("stays disabled by default (ABSENT_IS_OLD) and defaults enabled mode to bs_iv with zero klines/carry calls", async () => {
		vi.useFakeTimers();
		const logger = makeLogger();
		const wsFactory = vi.fn((url: string) => new FakeWs(url));
		const fetchImpl = vi.fn();
		const resolveMarket = vi.fn(async () => BTC_DIGITAL_MARKET);

		const offFeed = createCryptoFairValueFeed({
			logger,
			webSocketFactory: wsFactory,
			fetchImpl: fetchImpl as unknown as typeof fetch,
			resolveMarket,
		});
		expect(offFeed.getState()).toBe("disabled");
		const offSub = offFeed.register("0xbtc-dig", null, () => {});
		expect(offSub.current()).toBeNull();
		expect(wsFactory).not.toHaveBeenCalled();
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(resolveMarket).not.toHaveBeenCalled();
		expect(logger.infoLines[0]).toMatchObject({
			state: "disabled",
			error_code: "disabled_by_config",
		});
		offSub.stop();
		offFeed.close();

		const urls: string[] = [];
		const sockets: FakeWs[] = [];
		const bsFeed = createCryptoFairValueFeed({
			enabled: true,
			logger: makeLogger(),
			now: () => BASE_NOW_MS,
			random: () => 0,
			registerCoalesceMs: 0,
			webSocketFactory: (url) => {
				const ws = new FakeWs(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn(async (rawUrl: string) => {
				urls.push(rawUrl);
				return makeJsonResponse(makeRichDeribitOptions("BTC", BASE_NOW_MS));
			}) as unknown as typeof fetch,
		});
		const sub = bsFeed.register("0xbtc-dig", BTC_DIGITAL_MARKET, () => {});
		const barSub = bsFeed.register("0xbtc-bar", BTC_BARRIER_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		sockets[0]?.open();
		sockets[0]?.sendTicker("BTCUSDT", "90495", "90505");
		expect(sub.current()?.sourceId).toBe(BINANCE_DERIBIT_SOURCE_ID);
		expect(barSub.current()).toBeNull();
		expect(urls.some((u) => u.includes("/klines"))).toBe(false);
		expect(urls.some((u) => u.includes("kind=future"))).toBe(false);
		expect(urls.some((u) => u.includes("premiumIndex"))).toBe(false);
		barSub.stop();
		sub.stop();
		bsFeed.close();
	});

	it("matches direct library evaluation (< 1e-12) for forward VRP, funding VRP, and one-touch barriers", async () => {
		vi.useFakeTimers();
		const nowMs = BASE_NOW_MS;
		const klinesRaw = makeSynthetic5mKlines(nowMs, 48, 90_000);
		const optRaw = makeRichDeribitOptions("BTC", nowMs);
		const futRaw = makeDeribitFutures("BTC", nowMs);
		const premRaw = makeBinancePremium("BTCUSDT", nowMs);

		const runMode = async (
			pricingMode:
				| "rv_svi_forward_vrp_ensemble"
				| "rv_svi_forward_funding_vrp_ensemble",
			params: typeof CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
			expectedSourceId: string,
		) => {
			const sockets: FakeWs[] = [];
			const feed = createCryptoFairValueFeed({
				enabled: true,
				pricingMode,
				enableOneTouchBarriers: true,
				evaluator: createCryptoRvSviEnsembleEvaluator(
					params,
					DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
				),
				logger: makeLogger(),
				now: () => nowMs,
				random: () => 0,
				registerCoalesceMs: 0,
				rvLookbackDays: 2,
				webSocketFactory: (url) => {
					const ws = new FakeWs(url);
					sockets.push(ws);
					return ws;
				},
				fetchImpl: vi.fn(async (rawUrl: string) => {
					if (rawUrl.includes("/api/v3/klines"))
						return makeJsonResponse(klinesRaw);
					if (rawUrl.includes("kind=option")) return makeJsonResponse(optRaw);
					if (rawUrl.includes("kind=future")) return makeJsonResponse(futRaw);
					if (rawUrl.includes("premiumIndex")) return makeJsonResponse(premRaw);
					return new Response("not found", { status: 404 });
				}) as unknown as typeof fetch,
			});
			const digSub = feed.register("0xbtc-dig", BTC_DIGITAL_MARKET, () => {});
			const barSub = feed.register("0xbtc-bar", BTC_BARRIER_MARKET, () => {});
			await vi.advanceTimersByTimeAsync(0);
			sockets[0]?.open();
			sockets[0]?.sendTicker("BTCUSDT", "90495", "90505");

			const digFact = digSub.current();
			const barFact = barSub.current();
			expect(digFact?.sourceId).toBe(expectedSourceId);
			expect(barFact?.sourceId).toBe(CRYPTO_FAIR_BARRIER_DRIFTED_BGK_SOURCE_ID);

			// Direct step-by-step reference.
			const klines = klinesRaw.map((r) => ({
				openMs: Number(r[0]),
				closeMs: Number(r[6]),
				close: Number(r[4]),
			}));
			const hourlyRv = aggregateKlinesToHourlyRv(klines).filter(
				(h) => h.hourStartMs + HOUR_MS <= nowMs,
			);
			const diurnalProfile = buildCausalDiurnalVarianceProfile(
				hourlyRv.map((h) => ({
					hourStartMs: h.hourStartMs,
					variance: h.rvSumSq,
				})),
				nowMs,
			);
			const dbCarry = parseDeribitFuturesBookSummary(futRaw, "BTC", nowMs);
			const bnCarry = parseBinancePremiumIndexSnapshot(
				premRaw,
				"BTCUSDT",
				nowMs,
			);
			if (!dbCarry || !bnCarry) throw new Error("expected carry snapshots");
			const carrySnap = {
				observedAtMs: Math.min(dbCarry.observedAtMs, bnCarry.observedAtMs),
				datedCarryAnn: dbCarry.datedCarryAnn,
				deribitFundingAnn: dbCarry.deribitFundingAnn,
				binanceFundingAnn: bnCarry.binanceFundingAnn,
				deribitPerpBasis: dbCarry.deribitPerpBasis,
				binancePerpBasis: bnCarry.binancePerpBasis,
				indexPrice: dbCarry.indexPrice,
			};
			const sviSlices = ["31DEC26", "2JAN27", "5JAN27"].map((exp) => {
				const day = exp === "31DEC26" ? 31 : exp === "2JAN27" ? 2 : 5;
				const mon = exp === "31DEC26" ? 11 : 0;
				const yr = exp === "31DEC26" ? 2026 : 2027;
				const expMs = Date.UTC(yr, mon, day, 8, 0, 0);
				const tY = (expMs - nowMs) / MS_PER_YEAR;
				const mults = [0.88, 0.94, 0.98, 1.0, 1.02, 1.06, 1.12];
				const eIdx = exp === "31DEC26" ? 0 : exp === "2JAN27" ? 1 : 2;
				const pts = mults.map((m) => {
					const strike = Math.round((90_000 * m) / 100) * 100;
					const lm = Math.log(strike / 90_000);
					const iv = 0.55 + eIdx * 0.03 - 0.1 * lm + 0.35 * lm * lm;
					return { k: lm, w: iv * iv * tY };
				});
				const fit = fitRawSviSlice(pts, tY);
				if (!fit) throw new Error(`expected SVI fit for ${exp}`);
				return {
					expiryMs: expMs,
					forward: 90_000,
					observedAtMs: nowMs,
					tYears: tY,
					svi: fit.params,
				};
			});
			const lastKline = klines[klines.length - 1];
			if (!lastKline) throw new Error("expected klines");
			const rvObsMs = Math.min(lastKline.closeMs, nowMs);
			const refDig = evaluateCryptoRvSviTotalVarEnsemble(
				{
					direction: "above",
					strike: 90_000,
					spot: 90_500,
					spotObservedAtMs: nowMs,
					carry: carrySnap,
					hourlyRv,
					rvObservedAtMs: rvObsMs,
					sviSlices,
					expiryAtMs: EXPIRY_MS,
					asOfMs: nowMs,
					diurnalProfile,
					inverted: false,
				},
				{
					...params,
					maxSpotAgeMs: 15_000,
					maxSigmaAgeMs: 1_800_000,
					maxSviAgeMs: 180_000,
					maxCarryAgeMs: 300_000,
				},
			);
			const refBar = evaluateCryptoBarrierRvSviEnsemble(
				{
					touchDir: "up",
					barrier: 94_000,
					spot: 90_500,
					spotObservedAtMs: nowMs,
					carry: carrySnap,
					hourlyRv,
					rvObservedAtMs: rvObsMs,
					sviSlices,
					expiryAtMs: EXPIRY_MS,
					asOfMs: nowMs,
					diurnalProfile,
					inverted: false,
				},
				{
					...DEFAULT_CRYPTO_BARRIER_ENSEMBLE_PARAMS,
					maxSpotAgeMs: 15_000,
					maxSigmaAgeMs: 1_800_000,
					maxSviAgeMs: 180_000,
					maxCarryAgeMs: 300_000,
					requireCarry: true,
				},
			);
			expect(refDig.ok && refBar.ok).toBe(true);
			if (refDig.ok && digFact) {
				const expected = Math.min(1 - 1e-4, Math.max(1e-4, refDig.pStar));
				expect(Math.abs(digFact.pStar - expected)).toBeLessThan(1e-12);
			}
			if (refBar.ok && barFact) {
				const expected = Math.min(1 - 1e-4, Math.max(1e-4, refBar.pStar));
				expect(Math.abs(barFact.pStar - expected)).toBeLessThan(1e-12);
			}

			// Crossing barrier triggers immediate lock (pStar=1).
			sockets[0]?.sendTicker("BTCUSDT", "94000", "94010");
			expect(barSub.current()?.pStar).toBe(1);

			barSub.stop();
			digSub.stop();
			feed.close();
		};

		await runMode(
			"rv_svi_forward_vrp_ensemble",
			CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
			CRYPTO_FAIR_FORWARD_VRP_SOURCE_ID,
		);
		await runMode(
			"rv_svi_forward_funding_vrp_ensemble",
			CRYPTO_FORWARD_FUNDING_VRP_ENSEMBLE_PARAMS,
			CRYPTO_FAIR_FORWARD_FUNDING_VRP_SOURCE_ID,
		);
	});

	it("degrades fail-soft on Binance fapi 451, fails closed on missing/stale carry, and preserves 418 cooldown across stop/resubscribe (wia-345c6d05 #4)", async () => {
		vi.useFakeTimers();
		let nowMs = BASE_NOW_MS;
		const sockets: FakeWs[] = [];
		const logger = makeLogger();
		let fapiCalls = 0;
		let futuresOk = true;
		let klinesCalls = 0;
		let klines418 = false;

		const feed = createCryptoFairValueFeed({
			enabled: true,
			pricingMode: "rv_svi_forward_vrp_ensemble",
			evaluator: createCryptoRvSviEnsembleEvaluator(
				CRYPTO_FORWARD_VRP_ENSEMBLE_PARAMS,
			),
			logger,
			now: () => nowMs,
			random: () => 0,
			registerCoalesceMs: 0,
			rvLookbackDays: 2,
			maxCarryAgeMs: 20_000,
			carryPollMs: 10_000,
			binanceKlinesPollMs: 10_000,
			deribitPollMs: 10_000,
			webSocketFactory: (url) => {
				const ws = new FakeWs(url);
				sockets.push(ws);
				return ws;
			},
			fetchImpl: vi.fn(async (rawUrl: string) => {
				if (rawUrl.includes("premiumIndex")) {
					fapiCalls += 1;
					return new Response("geo blocked", { status: 451 });
				}
				if (rawUrl.includes("kind=future")) {
					return futuresOk
						? makeJsonResponse(makeDeribitFutures("BTC", nowMs))
						: new Response("down", { status: 500 });
				}
				if (rawUrl.includes("/api/v3/klines")) {
					klinesCalls += 1;
					return klines418
						? new Response("banned", {
								status: 418,
								headers: { "retry-after": "120" },
							})
						: makeJsonResponse(makeSynthetic5mKlines(nowMs, 48, 90_000));
				}
				return makeJsonResponse(makeRichDeribitOptions("BTC", nowMs));
			}) as unknown as typeof fetch,
		});

		const sub1 = feed.register("0xbtc-dig", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		sockets[0]?.open();
		sockets[0]?.sendTicker("BTCUSDT", "90000", "90010");
		// Binance fapi 451 latched -> still live via Deribit dated futures + funding.
		expect(sub1.current()?.sourceId).toBe(CRYPTO_FAIR_FORWARD_VRP_SOURCE_ID);
		expect(fapiCalls).toBe(1);
		expect(
			logger.infoLines.some((l) => l.error_code === "binance_fapi_geo_blocked"),
		).toBe(true);

		// Carry poll fails and ages out -> fails closed (null); fapi not re-probed.
		futuresOk = false;
		nowMs += 25_000;
		await vi.advanceTimersByTimeAsync(10_000);
		sockets[0]?.sendTicker("BTCUSDT", "90000", "90010");
		expect(sub1.current()).toBeNull();
		expect(fapiCalls).toBe(1);

		// Trigger 418 ban on Binance klines (120s cooldown), then stop() -> immediate register().
		futuresOk = true;
		klines418 = true;
		const callsBefore418 = klinesCalls;
		await vi.advanceTimersByTimeAsync(10_000);
		expect(klinesCalls).toBe(callsBefore418 + 1);
		expect(
			logger.warnLines.some(
				(l) =>
					l.error_code === "binance_klines_418" && l.retry_after_ms === 120_000,
			),
		).toBe(true);

		// Unsubscribe clears data caches, but MUST preserve klinesRateLimitedUntilMs.
		sub1.stop();
		const sub2 = feed.register("0xbtc-dig", BTC_DIGITAL_MARKET, () => {});
		await vi.advanceTimersByTimeAsync(0);
		expect(klinesCalls).toBe(callsBefore418 + 1); // ZERO premature probe!

		// Still blocked at +119s.
		nowMs += 119_000;
		await vi.advanceTimersByTimeAsync(119_000);
		expect(klinesCalls).toBe(callsBefore418 + 1);

		// Resumes cleanly at +120s.
		klines418 = false;
		nowMs += 1_000;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(klinesCalls).toBe(callsBefore418 + 2);

		sub2.stop();
		feed.close();
	});
});
