// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `rewards-universe-source` and `rewards-scanner-service`
 * (`task.1791071197`, covering review findings from `wia-ba243beb`).
 */

import { describe, expect, it, vi } from "vitest";
import {
	parseWeatherLocalDayWindow,
	parseWeatherMarketSpec,
} from "@/adapters/server/market-data/metar-weather-feed";
import {
	classifyCategory,
	computeGammaEventProbSum,
	createGammaEventProbSumReader,
	createRewardsUniverseSource,
	GAMMA_DEAD_TAIL_MAX_ASK,
	isSportsMarket,
	type RawRewardSeed,
	resolveEffectiveEndDateMs,
} from "@/adapters/server/market-data/rewards-universe-source";
import {
	rankRewardsAtVersion,
	resolveRewardsRankerVersion,
	selectRewardsSeedsToEnrich as selectSeedsToEnrich,
} from "@/features/algorithms/selectors";
import {
	createRewardsScannerService,
	type RewardsCandidatePort,
} from "@/features/rewards-scanner/server/rewards-scanner-service";

const BASE_NOW = 1_800_000_000_000;

function jsonResponse(payload: unknown): Response {
	return new Response(JSON.stringify(payload), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

describe("rewards-universe-source classifiers", () => {
	it("uses word boundaries so substring collisions never misclassify category", () => {
		expect(
			classifyCategory(
				"ukraine-ceasefire-2026",
				"Will Ukraine reach a ceasefire?",
			),
		).toBe("macro_politics");
		expect(
			classifyCategory("high-speed-train-launch", "New train line in Texas?"),
		).toBe("other");
		expect(
			classifyCategory("neural-brain-chip", "Brain interface milestone?"),
		).toBe("other");
		expect(
			classifyCategory("bahrain-gdp-growth", "Bahrain growth above 3%?"),
		).toBe("macro_politics");
		expect(
			classifyCategory("supply-constraint-2026", "Factory constraint eased?"),
		).toBe("other");
		expect(
			classifyCategory(
				"whether-method-death-together",
				"Whether this method avoids death together?",
			),
		).toBe("other");
		expect(
			classifyCategory(
				"highest-temperature-in-miami-on-december-27-2026",
				"Highest temperature in Miami 74-75F?",
			),
		).toBe("weather_daily");
		expect(
			classifyCategory("eth-above-4000", "Will ETH stay above 4000?"),
		).toBe("crypto");
	});

	it("excludes live will- sports futures while keeping weather, macro, and culture", () => {
		expect(
			isSportsMarket(
				"will-georgia-bulldogs-win-the-2027-cfp-national-championship",
				"will-georgia-bulldogs-win-the-2027-cfp-national-championship",
				"Will Georgia Bulldogs win the 2027 CFP National Championship?",
			),
		).toBe(true);
		expect(
			isSportsMarket(
				"will-darius-acuff-jrpt-win-the-2026-27-nba-rookie-of-the-year-award",
				null,
				"Will Darius Acuff win the 2026-27 NBA Rookie of the Year?",
			),
		).toBe(true);
		expect(
			isSportsMarket(
				"will-arsenal-win-the-2026-27-english-premier-league-epl-championship",
				null,
				"Will Arsenal win the 2026-27 English Premier League (EPL) championship?",
			),
		).toBe(true);
		expect(
			isSportsMarket(
				"will-jaxon-smith-njigba-finish-the-2026-27-nfl-regular-season-with-most-yards",
				null,
				"Will Jaxon Smith-Njigba finish the 2026-27 NFL regular season with most yards?",
			),
		).toBe(true);
		expect(
			isSportsMarket(
				"will-new-york-giants-win-the-2026-nfc-east",
				"pro-football-nfc-east-champion",
				"Will New York Giants win the 2026 NFC East?",
			),
		).toBe(true);
		expect(
			isSportsMarket(
				"ballon-dor-2026",
				null,
				"Who will win the 2026 Ballon d'Or?",
			),
		).toBe(true);
		expect(
			isSportsMarket(
				"highest-temperature-in-miami-on-december-27-2026",
				"miami-74-75f",
				"Highest temperature in Miami 74-75F?",
			),
		).toBe(false);
		expect(
			isSportsMarket(
				"will-the-us-strike-8-countries-in-2026",
				"will-the-us-strike-8-countries-in-2026",
				"Will the US strike 8 countries in 2026?",
			),
		).toBe(false);
	});
});

describe("createRewardsUniverseSource deterministic merge and hydration", () => {
	it("prefers Gamma metadata even when sampling resolves first and hydrates sibling eventSlug", async () => {
		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/events?")) {
				return jsonResponse([]);
			}
			if (url.includes("/markets?active=true") && url.includes("offset=0")) {
				await new Promise((r) => setTimeout(r, 25));
				return jsonResponse([
					{
						conditionId: "0xshared",
						slug: "shared-market-slug",
						question: "Shared macro question?",
						outcomes: '["Yes","No"]',
						clobTokenIds: '["t-shared-yes","t-shared-no"]',
						closed: false,
						acceptingOrders: true,
						volume24hr: 99999,
						liquidityNum: 12345,
						rewardsMaxSpread: 4.5,
						rewardsMinSize: 20,
						clobRewards: [{ rewardsDailyRate: 30 }],
						events: [{ slug: "gamma-parent-event" }],
					},
				]);
			}
			if (url.includes("/markets?active=true") && url.includes("offset=100")) {
				return jsonResponse([]);
			}
			if (url.includes("/sampling-markets")) {
				// Resolves immediately before gamma page 0!
				return jsonResponse({
					data: [
						{
							condition_id: "0xshared",
							market_slug: "sampling-stale-slug",
							question: "Shared macro question?",
							closed: false,
							accepting_orders: true,
							tokens: [
								{ token_id: "t-shared-yes", outcome: "Yes" },
								{ token_id: "t-shared-no", outcome: "No" },
							],
							rewards: {
								min_size: 20,
								max_spread: 4.5,
								rates: [{ rewards_daily_rate: 20 }],
							},
						},
						{
							condition_id: "0xsib1",
							market_slug: "will-the-us-strike-8-countries-in-2026",
							question: "Will the US strike 8 countries in 2026?",
							closed: false,
							accepting_orders: true,
							tokens: [
								{ token_id: "t-sib1-yes", outcome: "Yes" },
								{ token_id: "t-sib1-no", outcome: "No" },
							],
							rewards: {
								min_size: 20,
								max_spread: 4.5,
								rates: [{ rewards_daily_rate: 25 }],
							},
						},
						{
							condition_id: "0xsib2",
							market_slug: "will-the-us-strike-9-countries-in-2026",
							question: "Will the US strike 9 countries in 2026?",
							closed: false,
							accepting_orders: true,
							tokens: [
								{ token_id: "t-sib2-yes", outcome: "Yes" },
								{ token_id: "t-sib2-no", outcome: "No" },
							],
							rewards: {
								min_size: 20,
								max_spread: 4.5,
								rates: [{ rewards_daily_rate: 24 }],
							},
						},
					],
				});
			}
			if (url.includes("/markets?condition_ids=")) {
				return jsonResponse([
					{
						conditionId: "0xsib1",
						slug: "will-the-us-strike-8-countries-in-2026",
						volume24hr: 5000,
						liquidityNum: 2000,
						events: [{ slug: "us-strike-countries-2026" }],
					},
					{
						conditionId: "0xsib2",
						slug: "will-the-us-strike-9-countries-in-2026",
						volume24hr: 4000,
						liquidityNum: 1500,
						events: [{ slug: "us-strike-countries-2026" }],
					},
				]);
			}
			if (url.includes("/book?")) {
				return jsonResponse({
					bids: [{ price: "0.48", size: "30" }],
					asks: [{ price: "0.52", size: "30" }],
				});
			}
			if (url.includes("/v2/prices-history?")) {
				return jsonResponse({
					data: [
						{ timestamp: (BASE_NOW - 86_400_000) / 1000, price: 0.5 },
						{ timestamp: BASE_NOW / 1000, price: 0.505 },
					],
				});
			}
			throw new Error(`unexpected url: ${url}`);
		});

		const source = createRewardsUniverseSource({
			fetchFn,
			selectSeeds: (seeds, opts) => selectSeedsToEnrich(seeds, opts),
		});
		const res = await source.read();

		const shared = res.candidates.find((c) => c.conditionId === "0xshared");
		expect(shared?.eventSlug).toBe("gamma-parent-event");
		expect(shared?.volume24hUsd).toBe(99999);
		expect(shared?.liquidityUsd).toBe(12345);

		const sib1 = res.candidates.find((c) => c.conditionId === "0xsib1");
		const sib2 = res.candidates.find((c) => c.conditionId === "0xsib2");
		expect(sib1?.eventSlug).toBe("us-strike-countries-2026");
		expect(sib2?.eventSlug).toBe("us-strike-countries-2026");
		expect(sib1?.volume24hUsd).toBe(5000);
		expect(res.warnings).toEqual([]);
	});
});

describe("createRewardsScannerService", () => {
	it("coalesces concurrent scans into one read and avoids /event/<slug>/<slug> URLs", async () => {
		const candidate: RewardsCandidatePort = {
			conditionId: "0xc1",
			eventSlug: "single-market-event",
			marketSlug: "single-market-event",
			question: "Single market event?",
			category: "macro_politics",
			isSports: false,
			outcomes: ["Yes", "No"],
			tokenIds: ["ty", "tn"],
			dailyRateUsd: 25,
			maxSpreadCents: 4.5,
			minSizeShares: 20,
			feesEnabled: true,
			closed: false,
			endDateMs: BASE_NOW + 24 * 3_600_000,
			volume24hUsd: 1000,
			liquidityUsd: 500,
			bids: [{ price: 0.485, size: 25 }],
			asks: [{ price: 0.515, size: 25 }],
			priceHistory: [
				{ tsMs: BASE_NOW - 86_400_000, price: 0.5 },
				{ tsMs: BASE_NOW, price: 0.505 },
			],
		};

		const readUniverse = vi.fn(async () => {
			await new Promise((r) => setTimeout(r, 15));
			return {
				candidates: [candidate],
				scannedCount: 1,
				scoredWithBookCount: 1,
				warnings: [],
			};
		});

		const svc = createRewardsScannerService({
			readUniverse,
			resolveVersion: resolveRewardsRankerVersion,
			defaultVersionId: "rewards-ranker/v1",
			rankMarkets: rankRewardsAtVersion,
			logger: { info: vi.fn(), warn: vi.fn() },
			scanEventName: "poly.rewards.scan",
			now: () => BASE_NOW,
		});

		const [r1, r2] = await Promise.all([
			svc.getCandidates({ slotCapUsd: 50, limit: 10 }),
			svc.getCandidates({ slotCapUsd: 50, limit: 10 }),
		]);

		expect(readUniverse).toHaveBeenCalledTimes(1);
		expect(r1.ok).toBe(true);
		expect(r2.ok).toBe(true);
		if (r1.ok) {
			expect(r1.snapshot.candidates[0]?.polymarketUrl).toBe(
				"https://polymarket.com/event/single-market-event",
			);
		}
		// Third call within TTL reuses cached universe read.
		const r3 = await svc.getCandidates({ slotCapUsd: 50, limit: 10 });
		expect(r3.ok).toBe(true);
		expect(readUniverse).toHaveBeenCalledTimes(1);
	});

	it("surfaces degraded status on warnings and upstream_unavailable on read failure", async () => {
		const degradedSvc = createRewardsScannerService({
			readUniverse: vi.fn(async () => ({
				candidates: [],
				scannedCount: 3,
				scoredWithBookCount: 0,
				warnings: ["gamma_markets_page_partial_failure"],
			})),
			resolveVersion: resolveRewardsRankerVersion,
			defaultVersionId: "rewards-ranker/v1",
			rankMarkets: rankRewardsAtVersion,
			logger: { info: vi.fn(), warn: vi.fn() },
			scanEventName: "poly.rewards.scan",
			now: () => BASE_NOW,
		});
		const deg = await degradedSvc.getCandidates();
		expect(deg.ok).toBe(true);
		if (deg.ok) {
			expect(deg.snapshot.status).toBe("degraded");
			expect(deg.snapshot.warnings).toEqual([
				"gamma_markets_page_partial_failure",
			]);
		}

		const failSvc = createRewardsScannerService({
			readUniverse: vi.fn(async () => {
				throw new Error("boom");
			}),
			resolveVersion: resolveRewardsRankerVersion,
			defaultVersionId: "rewards-ranker/v1",
			rankMarkets: rankRewardsAtVersion,
			logger: { info: vi.fn(), warn: vi.fn() },
			scanEventName: "poly.rewards.scan",
			now: () => BASE_NOW,
		});
		const failed = await failSvc.getCandidates();
		expect(failed).toEqual({
			ok: false,
			error: "upstream_unavailable",
			warnings: ["rewards_universe_fetch_failed"],
		});
	});
});

describe("true local station weather clock (dayEndUtcMs)", () => {
	it("derives station-local dayEndUtcMs = date - 3h for Beijing, Miami, and top-tail brackets", () => {
		const beijingUrl =
			"https://aviationweather.gov/api/data/metar?ids=ZBAA&format=raw&date=2026-12-27T19:00:00Z&hours=30";
		const miamiUrl =
			"https://aviationweather.gov/api/data/metar?ids=KMIA&format=raw&date=2026-12-28T08:00:00Z&hours=30";
		const placeholderMs = Date.parse("2026-12-27T12:00:00.000Z");

		expect(parseWeatherLocalDayWindow(beijingUrl)).toEqual({
			icao: "ZBAA",
			dayStartUtcMs: Date.parse("2026-12-26T16:00:00.000Z"),
			dayEndUtcMs: Date.parse("2026-12-27T16:00:00.000Z"),
		});
		expect(resolveEffectiveEndDateMs(placeholderMs, beijingUrl)).toBe(
			Date.parse("2026-12-27T16:00:00.000Z"),
		);
		expect(resolveEffectiveEndDateMs(placeholderMs, miamiUrl)).toBe(
			Date.parse("2026-12-28T05:00:00.000Z"),
		);
		// Top-tail brackets return null for parseWeatherMarketSpec yet still get true dayEndUtcMs.
		expect(
			parseWeatherMarketSpec({
				resolutionSource: beijingUrl,
				groupItemTitle: "25°C or higher",
			}),
		).toBeNull();
		expect(resolveEffectiveEndDateMs(placeholderMs, beijingUrl)).toBe(
			Date.parse("2026-12-27T16:00:00.000Z"),
		);
	});

	it("falls back to gammaEndDateMs for non-METAR, HTTP, malformed, invalid-ICAO, missing-date, and null inputs", () => {
		const fallback = Date.parse("2026-12-27T12:00:00.000Z");
		for (const bad of [
			null,
			undefined,
			"",
			"not-a-url",
			"https://example.com/api/data/metar?ids=ZBAA&date=2026-12-27T19:00:00Z",
			"http://aviationweather.gov/api/data/metar?ids=ZBAA&date=2026-12-27T19:00:00Z",
			"https://aviationweather.gov/api/data/taf?ids=ZBAA&date=2026-12-27T19:00:00Z",
			"https://aviationweather.gov/api/data/metar?ids=BAD&date=2026-12-27T19:00:00Z",
			"https://aviationweather.gov/api/data/metar?ids=ZBAA",
			"https://aviationweather.gov/api/data/metar?ids=ZBAA&date=not-a-date",
		]) {
			expect(parseWeatherLocalDayWindow(bad)).toBeNull();
			expect(resolveEffectiveEndDateMs(fallback, bad)).toBe(fallback);
		}
		expect(resolveEffectiveEndDateMs(null, null)).toBeNull();
	});

	it("overrides placeholder Gamma endDateMs for both Gamma weather events and sampling-only hydration", async () => {
		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/events?")) {
				return jsonResponse([
					{
						slug: "highest-temperature-in-beijing-on-december-27-2026",
						endDate: "2026-12-27T12:00:00Z",
						markets: [
							{
								conditionId: "0xbeijing",
								slug: "highest-temperature-in-beijing-on-december-27-2026-4c",
								question: "Highest temperature in Beijing be 4°C?",
								groupItemTitle: "4°C",
								resolutionSource:
									"https://aviationweather.gov/api/data/metar?ids=ZBAA&format=raw&date=2026-12-27T19:00:00Z&hours=30",
								outcomes: '["Yes","No"]',
								clobTokenIds: '["t-bj-y","t-bj-n"]',
								closed: false,
								acceptingOrders: true,
								endDate: "2026-12-27T12:00:00Z",
								rewardsMaxSpread: 4.5,
								rewardsMinSize: 20,
								clobRewards: [{ rewardsDailyRate: 30 }],
							},
						],
					},
				]);
			}
			if (url.includes("/markets?active=true")) {
				return jsonResponse([]);
			}
			if (url.includes("/sampling-markets")) {
				return jsonResponse({
					data: [
						{
							condition_id: "0xmiami_sampling",
							market_slug:
								"highest-temperature-in-miami-on-december-27-2026-80-81f",
							question: "Highest temperature in Miami between 80°F and 81°F?",
							closed: false,
							accepting_orders: true,
							end_date_iso: "2026-12-27T12:00:00Z",
							tokens: [
								{ token_id: "t-mia-y", outcome: "Yes" },
								{ token_id: "t-mia-n", outcome: "No" },
							],
							rewards: {
								min_size: 20,
								max_spread: 4.5,
								rates: [{ rewards_daily_rate: 25 }],
							},
						},
					],
				});
			}
			if (url.includes("/markets?condition_ids=")) {
				return jsonResponse([
					{
						conditionId: "0xmiami_sampling",
						slug: "highest-temperature-in-miami-on-december-27-2026-80-81f",
						events: [
							{
								slug: "highest-temperature-in-miami-on-december-27-2026",
								resolutionSource:
									"https://aviationweather.gov/api/data/metar?ids=KMIA&format=raw&date=2026-12-28T08:00:00Z&hours=30",
							},
						],
					},
				]);
			}
			if (url.includes("/book?")) {
				return jsonResponse({
					bids: [{ price: "0.48", size: "30" }],
					asks: [{ price: "0.52", size: "30" }],
				});
			}
			if (url.includes("/v2/prices-history?")) {
				return jsonResponse({ data: [] });
			}
			throw new Error(`unexpected url: ${url}`);
		});

		const res = await createRewardsUniverseSource({
			fetchFn,
			now: () => Date.parse("2026-12-27T04:00:00.000Z"),
			selectSeeds: (seeds, opts) => selectSeedsToEnrich(seeds, opts),
		}).read();
		const bj = res.candidates.find((c) => c.conditionId === "0xbeijing");
		const mia = res.candidates.find(
			(c) => c.conditionId === "0xmiami_sampling",
		);
		expect(bj?.endDateMs).toBe(Date.parse("2026-12-27T16:00:00.000Z"));
		expect(mia?.endDateMs).toBe(Date.parse("2026-12-28T05:00:00.000Z"));
	});

	it("exempts unhydrated sampling-only weather seeds from placeholder 12:00Z expiry pre-filter", async () => {
		const requestedUrls: string[] = [];
		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url.includes("/events?")) return jsonResponse([]);
			if (url.includes("/markets?active=true")) return jsonResponse([]);
			if (url.includes("/sampling-markets")) {
				return jsonResponse({
					data: [
						{
							condition_id: "0xmiami_sampling",
							market_slug:
								"highest-temperature-in-miami-on-december-27-2026-80-81f",
							question: "Highest temperature in Miami between 80°F and 81°F?",
							closed: false,
							accepting_orders: true,
							end_date_iso: "2026-12-27T12:00:00Z",
							tokens: [
								{ token_id: "t-mia-y", outcome: "Yes" },
								{ token_id: "t-mia-n", outcome: "No" },
							],
							rewards: {
								min_size: 20,
								max_spread: 4.5,
								rates: [{ rewards_daily_rate: 25 }],
							},
						},
					],
				});
			}
			if (url.includes("/markets?condition_ids=")) {
				return jsonResponse([
					{
						conditionId: "0xmiami_sampling",
						slug: "highest-temperature-in-miami-on-december-27-2026-80-81f",
						events: [
							{
								slug: "highest-temperature-in-miami-on-december-27-2026",
								resolutionSource:
									"https://aviationweather.gov/api/data/metar?ids=KMIA&format=raw&date=2026-12-28T08:00:00Z&hours=30",
							},
						],
					},
				]);
			}
			if (url.includes("/book?")) {
				return jsonResponse({
					bids: [{ price: "0.48", size: "30" }],
					asks: [{ price: "0.52", size: "30" }],
				});
			}
			if (url.includes("/v2/prices-history?")) {
				return jsonResponse({ data: [] });
			}
			throw new Error(`unexpected url: ${url}`);
		});

		const res = await createRewardsUniverseSource({
			fetchFn,
			now: () => Date.parse("2026-12-27T11:30:00.000Z"),
			selectSeeds: (seeds, opts) => selectSeedsToEnrich(seeds, opts),
		}).read();
		expect(
			requestedUrls.some(
				(u) => u.includes("limit=100") && u.includes("tag_slug=weather"),
			),
		).toBe(true);
		const mia = res.candidates.find(
			(c) => c.conditionId === "0xmiami_sampling",
		);
		expect(mia?.endDateMs).toBe(Date.parse("2026-12-28T05:00:00.000Z"));
	});
});

function makeSeed(overrides: Partial<RawRewardSeed> = {}): RawRewardSeed {
	return {
		conditionId: "0xseed",
		eventSlug: "highest-temperature-in-nyc-on-december-28-2026",
		marketSlug: "nyc-40f",
		question: "Highest temperature in NYC be 40°F?",
		category: "weather_daily",
		isSports: false,
		outcomes: ["Yes", "No"],
		tokenIds: ["ty", "tn"],
		dailyRateUsd: 25,
		maxSpreadCents: 4.5,
		minSizeShares: 20,
		feesEnabled: true,
		closed: false,
		endDateMs: BASE_NOW + 24 * 3_600_000,
		volume24hUsd: 1000,
		liquidityUsd: 500,
		...overrides,
	};
}

describe("selectSeedsToEnrich (Wave 7 pre-filter, round-robin, non-weather reserve)", () => {
	it("drops blown-out spreads, extreme tails, and near-expiry pools while keeping missing books fail-open", () => {
		const selected = selectSeedsToEnrich(
			[
				makeSeed({
					conditionId: "0xblown",
					gammaBestBid: 0.44,
					gammaBestAsk: 0.56,
				}),
				makeSeed({
					conditionId: "0xlow",
					gammaBestBid: 0.05,
					gammaBestAsk: 0.08,
				}),
				makeSeed({
					conditionId: "0xhigh",
					gammaBestBid: 0.92,
					gammaBestAsk: 0.95,
				}),
				makeSeed({
					conditionId: "0xexpiring",
					endDateMs: BASE_NOW + 60 * 60_000,
				}),
				makeSeed({
					conditionId: "0xhealthy",
					gammaBestBid: 0.48,
					gammaBestAsk: 0.52,
				}),
				makeSeed({
					conditionId: "0xnobook",
					gammaBestBid: null,
					gammaBestAsk: null,
				}),
				makeSeed({
					conditionId: "0xcrossed",
					gammaBestBid: 0.55,
					gammaBestAsk: 0.5,
				}),
			],
			{ maxEnrich: 12, nowMs: BASE_NOW },
		);
		expect(selected.map((s) => s.conditionId).sort()).toEqual([
			"0xcrossed",
			"0xhealthy",
			"0xnobook",
		]);
	});

	it("round-robins distinct events before taking second brackets and reserves non-weather slots without duplication", () => {
		const seeds: RawRewardSeed[] = [
			makeSeed({ conditionId: "0xnyc1", eventSlug: "nyc", dailyRateUsd: 50 }),
			makeSeed({ conditionId: "0xnyc2", eventSlug: "nyc", dailyRateUsd: 49 }),
			makeSeed({ conditionId: "0xnyc3", eventSlug: "nyc", dailyRateUsd: 48 }),
			makeSeed({ conditionId: "0xmia1", eventSlug: "miami", dailyRateUsd: 30 }),
			makeSeed({
				conditionId: "0xchi1",
				eventSlug: "chicago",
				dailyRateUsd: 28,
			}),
			makeSeed({ conditionId: "0xla1", eventSlug: "la", dailyRateUsd: 27 }),
			makeSeed({
				conditionId: "0xmac1",
				eventSlug: "fed-cuts",
				category: "macro_politics",
				dailyRateUsd: 100,
			}),
			makeSeed({
				conditionId: "0xmac2",
				eventSlug: "iran-deal",
				category: "macro_politics",
				dailyRateUsd: 80,
			}),
		];
		// cap=6 -> reserveOther = min(2, min(8, floor(6/6))) = 1; weatherTake = 5 -> 4 distinct cities first, then nyc2; backfill adds mac2 (no dupe of mac1)!
		const res6 = selectSeedsToEnrich(seeds, { maxEnrich: 6, nowMs: BASE_NOW });
		expect(res6.map((s) => s.conditionId)).toEqual([
			"0xnyc1",
			"0xmia1",
			"0xchi1",
			"0xla1",
			"0xnyc2",
			"0xmac1",
		]);

		// Backfill when weather < cap - reserveOther does not duplicate reserved non-weather seed.
		const res8 = selectSeedsToEnrich(seeds, { maxEnrich: 8, nowMs: BASE_NOW });
		expect(new Set(res8.map((s) => s.conditionId)).size).toBe(8);
		expect(res8.map((s) => s.conditionId)).toContain("0xmac1");
		expect(res8.map((s) => s.conditionId)).toContain("0xmac2");

		// Small maxEnrich < 6 returns cleanly with 0 reserved crash.
		const res4 = selectSeedsToEnrich(seeds, { maxEnrich: 4, nowMs: BASE_NOW });
		expect(res4.map((s) => s.conditionId)).toEqual([
			"0xnyc1",
			"0xmia1",
			"0xchi1",
			"0xla1",
		]);
		expect(
			selectSeedsToEnrich(seeds, { maxEnrich: 0, nowMs: BASE_NOW }),
		).toEqual([]);
	});
});

describe("computeGammaEventProbSum & createGammaEventProbSumReader (task.1791071402)", () => {
	it("computes dead-tail sum with bid=0 strictly when 0 < bestAsk <= GAMMA_DEAD_TAIL_MAX_ASK and rejects blank/non-tail quotes", () => {
		expect(GAMMA_DEAD_TAIL_MAX_ASK).toBe(0.02);
		const mk = (
			conditionId: string,
			bestBid: number | string | null | undefined,
			bestAsk: number | string | null | undefined,
			extra: Record<string, unknown> = {},
		) => ({
			conditionId,
			closed: false,
			acceptingOrders: true,
			negRisk: true,
			bestBid,
			bestAsk,
			...extra,
		});

		// Matches live Gamma Dallas/Warsaw shape: dead tails (bestBid null, bestAsk <= 0.02)
		const validDeadTail = computeGammaEventProbSum({
			slug: "highest-temperature-in-dallas-on-december-28-2026",
			negRisk: true,
			markets: [
				mk("0x1", null, 0.002),
				mk("0x2", undefined, 0.02),
				mk("0x3", 0.48, 0.5),
				mk("0x4", 0.49, 0.51),
			],
		});
		expect(validDeadTail).toBeCloseTo(0.001 + 0.01 + 0.49 + 0.5, 10);

		// Overround event sum (> 1.03) is passed through faithfully.
		const overround = computeGammaEventProbSum({
			slug: "overround-ev",
			negRisk: true,
			markets: [mk("0x1", 0.53, 0.54), mk("0x2", 0.53, 0.54)],
		});
		expect(overround).toBeCloseTo(1.07, 10);

		// Non-tail one-sided (bestAsk > 0.02 with bestBid null) fails safe to null.
		expect(
			computeGammaEventProbSum({
				slug: "non-tail-null-bid",
				negRisk: true,
				markets: [mk("0x1", null, 0.021), mk("0x2", 0.48, 0.5)],
			}),
		).toBeNull();

		// Blank-string bestBid must NOT coerce to 0.
		expect(
			computeGammaEventProbSum({
				slug: "blank-bid",
				negRisk: true,
				markets: [mk("0x1", "", 0.002), mk("0x2", 0.48, 0.5)],
			}),
		).toBeNull();

		// Blank-string bestAsk must NOT coerce to 0.
		expect(
			computeGammaEventProbSum({
				slug: "blank-ask",
				negRisk: true,
				markets: [mk("0x1", 0.48, "  "), mk("0x2", 0.48, 0.5)],
			}),
		).toBeNull();

		// acceptingOrders === false or non-negRisk returns null.
		expect(
			computeGammaEventProbSum({
				slug: "not-accepting",
				negRisk: true,
				markets: [
					mk("0x1", 0.48, 0.5, { acceptingOrders: false }),
					mk("0x2", 0.48, 0.5),
				],
			}),
		).toBeNull();
		expect(
			computeGammaEventProbSum({
				slug: "non-negrisk",
				negRisk: false,
				markets: [
					mk("0x1", 0.48, 0.5, { negRisk: false }),
					mk("0x2", 0.48, 0.5, { negRisk: false }),
				],
			}),
		).toBeNull();
	});

	it("coalesces single-flight fetches, preserves original cache timestamp, matches exact slug, ignores failures, and evicts FIFO", async () => {
		let nowMs = BASE_NOW;
		const eventBody = (slug: string, bid = 0.5, ask = 0.52) => [
			{
				slug: "wrong-slug-first",
				negRisk: true,
				markets: [
					{
						conditionId: "0xw1",
						closed: false,
						acceptingOrders: true,
						bestBid: 0.9,
						bestAsk: 0.95,
					},
					{
						conditionId: "0xw2",
						closed: false,
						acceptingOrders: true,
						bestBid: 0.9,
						bestAsk: 0.95,
					},
				],
			},
			{
				slug,
				negRisk: true,
				markets: [
					{
						conditionId: "0x1",
						closed: false,
						acceptingOrders: true,
						bestBid: null,
						bestAsk: 0.002,
					},
					{
						conditionId: "0x2",
						closed: false,
						acceptingOrders: true,
						bestBid: bid,
						bestAsk: ask,
					},
				],
			},
		];

		let calls = 0;
		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			calls += 1;
			const url = String(input);
			if (url.includes("err-event")) {
				return new Response("boom", { status: 500 });
			}
			if (url.includes("miss-event")) {
				return jsonResponse([{ slug: "other-event", negRisk: true, markets: [] }]);
			}
			await new Promise((r) => setTimeout(r, 10));
			const match = /slug=([^&]+)/.exec(url);
			const slug = match?.[1] ? decodeURIComponent(match[1]) : "";
			return jsonResponse(eventBody(slug));
		});

		const reader = createGammaEventProbSumReader({
			fetchFn,
			ttlMs: 20_000,
			maxEntries: 2,
			now: () => nowMs,
		});

		expect(await reader.read("   ")).toBeNull();
		expect(calls).toBe(0);

		// Concurrent calls coalesce into one HTTP read.
		const [r1, r2] = await Promise.all([
			reader.read("Event-A"),
			reader.read("  event-a "),
		]);
		expect(calls).toBe(1);
		expect(r1?.eventSumProb).toBeCloseTo(0.001 + 0.51, 10);
		expect(r1?.observedAtMs).toBe(BASE_NOW);
		expect(r2).toEqual(r1);

		// Cache hit advances clock but preserves ORIGINAL fetch observedAtMs.
		nowMs = BASE_NOW + 10_000;
		const rHit = await reader.read("event-a");
		expect(calls).toBe(1);
		expect(rHit?.observedAtMs).toBe(BASE_NOW);

		// Error & slug-miss return null and do NOT cache.
		expect(await reader.read("err-event")).toBeNull();
		expect(await reader.read("miss-event")).toBeNull();
		expect(calls).toBe(3);

		// FIFO eviction at maxEntries=2: adding event-b and event-c evicts event-a.
		nowMs = BASE_NOW + 11_000;
		await reader.read("event-b");
		nowMs = BASE_NOW + 12_000;
		await reader.read("event-c");
		const beforeRefetch = calls;
		await reader.read("event-a");
		expect(calls).toBe(beforeRefetch + 1);
	});
});
