// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/market-data/kalshi-weather-feed`
 * Purpose: Unit tests for the unauthenticated public Kalshi 30-series weather
 *   ladder adapter (`story.5077` / `subtask.5023`).
 */

import type { LoggerPort } from "@cogni/poly-market-provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createKalshiWeatherFeed,
	extractKalshiRulesPrimaryIcao,
	formatStationLocalDateIso,
	KALSHI_US_WEATHER_SERIES_MAP,
	KALSHI_WEATHER_MAX_RESPONSE_BYTES,
	KALSHI_WEATHER_MIN_REQUEST_SPACING_MS,
	parseKalshiBracketBoundsF,
	parseKalshiEventLocalDateIso,
	parseKalshiWeatherEventsResponse,
	resolveKalshiSeriesTicker,
} from "@/adapters/server/market-data/kalshi-weather-feed";

function createTestLogger() {
	const info: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
	const warn: Array<{ fields: Record<string, unknown>; msg?: string }> = [];
	const logger: LoggerPort = {
		info(fields, msg) {
			info.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		warn(fields, msg) {
			warn.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		error(fields, msg) {
			warn.push({ fields: (fields ?? {}) as Record<string, unknown>, msg });
		},
		debug() {},
		child() {
			return logger;
		},
	};
	return { logger, info, warn };
}

function makeJsonResponse(
	body: unknown,
	init?: { status?: number; headers?: Record<string, string> },
): Response {
	return new Response(JSON.stringify(body), {
		status: init?.status ?? 200,
		headers: {
			"content-type": "application/json",
			...(init?.headers ?? {}),
		},
	});
}

afterEach(() => {
	vi.useRealTimers();
});

describe("kalshi-weather-feed D5b 30-series US mapping", () => {
	it("maps all 15 exact-ICAO US stations across daily_high and daily_low including all 10 KXHIGHT* tickers", () => {
		const expected: Record<string, { daily_high: string; daily_low: string }> =
			{
				KMIA: { daily_high: "KXHIGHMIA", daily_low: "KXLOWTMIA" },
				KLAX: { daily_high: "KXHIGHLAX", daily_low: "KXLOWTLAX" },
				KPHL: { daily_high: "KXHIGHPHIL", daily_low: "KXLOWTPHIL" },
				KDCA: { daily_high: "KXHIGHTDC", daily_low: "KXLOWTDC" },
				KDEN: { daily_high: "KXHIGHDEN", daily_low: "KXLOWTDEN" },
				KAUS: { daily_high: "KXHIGHAUS", daily_low: "KXLOWTAUS" },
				KATL: { daily_high: "KXHIGHTATL", daily_low: "KXLOWTATL" },
				KBOS: { daily_high: "KXHIGHTBOS", daily_low: "KXLOWTBOS" },
				KDFW: { daily_high: "KXHIGHTDAL", daily_low: "KXLOWTDAL" },
				KHOU: { daily_high: "KXHIGHTHOU", daily_low: "KXLOWTHOU" },
				KLAS: { daily_high: "KXHIGHTLV", daily_low: "KXLOWTLV" },
				KSEA: { daily_high: "KXHIGHTSEA", daily_low: "KXLOWTSEA" },
				KSFO: { daily_high: "KXHIGHTSFO", daily_low: "KXLOWTSFO" },
				KPHX: { daily_high: "KXHIGHTPHX", daily_low: "KXLOWTPHX" },
				KMSP: { daily_high: "KXHIGHTMIN", daily_low: "KXLOWTMIN" },
			};
		expect(Object.keys(KALSHI_US_WEATHER_SERIES_MAP).sort()).toEqual(
			Object.keys(expected).sort(),
		);
		const allTickers = new Set<string>();
		let kxhightCount = 0;
		for (const [icao, pair] of Object.entries(expected)) {
			expect(resolveKalshiSeriesTicker(icao, "daily_high")).toBe(
				pair.daily_high,
			);
			expect(resolveKalshiSeriesTicker(icao, "daily_low")).toBe(pair.daily_low);
			allTickers.add(pair.daily_high);
			allTickers.add(pair.daily_low);
			if (pair.daily_high.startsWith("KXHIGHT")) kxhightCount += 1;
		}
		expect(allTickers.size).toBe(30);
		expect(kxhightCount).toBe(10);
		expect(resolveKalshiSeriesTicker("KLGA", "daily_high")).toBeNull();
		expect(resolveKalshiSeriesTicker("KORD", "daily_high")).toBeNull();
		expect(resolveKalshiSeriesTicker("KDAL", "daily_high")).toBeNull();
	});
});

describe("extractKalshiRulesPrimaryIcao strict matching", () => {
	it("extracts exact airport ICAOs and rejects missing, ambiguous, and uppercase English words", () => {
		expect(
			extractKalshiRulesPrimaryIcao(
				"If the maximum temperature recorded at Miami (CLIMIA) for Jan 1, 2027, is less than 70° fahrenheit according to The Weather Company, then the market resolves to Yes.",
			),
		).toBe("KMIA");
		expect(
			extractKalshiRulesPrimaryIcao(
				"If the maximum temperature recorded at Dallas (CLIDFW) for Jan 1, 2027, is greater than 65° fahrenheit, then the market resolves to Yes.",
			),
		).toBe("KDFW");
		expect(
			extractKalshiRulesPrimaryIcao(
				"If the maximum temperature recorded at Salt Lake City (CLISLC) for Jan 1, 2027, is greater than 40° fahrenheit, then the market resolves to Yes.",
			),
		).toBe("KSLC");
		expect(
			extractKalshiRulesPrimaryIcao(
				"Highest temperature at Miami International Airport (CLISLC) per NWS CLI.",
			),
		).toBeNull();
		expect(
			extractKalshiRulesPrimaryIcao(
				"Highest temperature recorded at Miami International Airport (KMIA) per NWS CLI.",
			),
		).toBe("KMIA");
		expect(
			extractKalshiRulesPrimaryIcao(
				"Highest temperature at Ronald Reagan Washington National Airport.",
			),
		).toBe("KDCA");
		expect(
			extractKalshiRulesPrimaryIcao(
				"Daily high at Dallas Love Field — MUST KEEP record.",
			),
		).toBe("KDAL");
		expect(
			extractKalshiRulesPrimaryIcao(
				"Daily high at Dallas/Fort Worth International Airport.",
			),
		).toBe("KDFW");
		expect(
			extractKalshiRulesPrimaryIcao(
				"MUST KNOW AND KEEP reading NWS climate report for Miami International Airport.",
			),
		).toBe("KMIA");
		expect(extractKalshiRulesPrimaryIcao("")).toBeNull();
		expect(extractKalshiRulesPrimaryIcao(null)).toBeNull();
		expect(extractKalshiRulesPrimaryIcao(undefined)).toBeNull();
		expect(
			extractKalshiRulesPrimaryIcao(
				"Comparison between Dallas/Fort Worth International Airport and Dallas Love Field.",
			),
		).toBeNull();
		expect(
			extractKalshiRulesPrimaryIcao("Daily temperature reported tomorrow."),
		).toBeNull();
	});
});

describe("parseKalshiBracketBoundsF and parseKalshiWeatherEventsResponse", () => {
	it("parses between, greater, greater_or_equal, less, less_or_equal, and Fahrenheit subtitle fallback", () => {
		expect(
			parseKalshiBracketBoundsF({
				strike_type: "between",
				floor_strike: 70,
				cap_strike: 71,
			}),
		).toEqual({ lo: 70, hi: 71 });
		expect(
			parseKalshiBracketBoundsF({ strike_type: "greater", floor_strike: 75 }),
		).toEqual({ lo: 76, hi: null });
		expect(
			parseKalshiBracketBoundsF({
				strike_type: "greater_or_equal",
				floor_strike: 75,
			}),
		).toEqual({ lo: 75, hi: null });
		expect(
			parseKalshiBracketBoundsF({ strike_type: "less", cap_strike: 65 }),
		).toEqual({ lo: null, hi: 64 });
		expect(
			parseKalshiBracketBoundsF({
				strike_type: "less_or_equal",
				cap_strike: 65,
			}),
		).toEqual({ lo: null, hi: 65 });
		expect(parseKalshiBracketBoundsF({ yes_sub_title: "72° to 73°F" })).toEqual(
			{ lo: 72, hi: 73 },
		);
		expect(
			parseKalshiBracketBoundsF({ yes_sub_title: "71° or below" }),
		).toEqual({ lo: null, hi: 71 });
		expect(
			parseKalshiBracketBoundsF({ yes_sub_title: "74° or higher" }),
		).toEqual({ lo: 74, hi: null });
		expect(
			parseKalshiBracketBoundsF({ yes_sub_title: "20° to 21°C" }),
		).toBeNull();
	});

	it("rejects KDFW!=KDAL mismatch, event/market rules conflict, missing rules_primary, duplicate (lo,hi), and drops ask<bid and spread>0.18", () => {
		const res = parseKalshiWeatherEventsResponse({
			seriesTicker: "KXHIGHTDAL",
			stationIcao: "KDFW",
			temperatureMode: "daily_high",
			receiptAtMs: 1_767_200_000_000,
			body: {
				events: [
					{
						event_ticker: "KXHIGHTDAL-26DEC31",
						markets: [
							{
								rules_primary: "Highest temperature at Dallas Love Field.",
								strike_type: "between",
								floor_strike: 60,
								cap_strike: 61,
								yes_bid_dollars: "0.40",
								yes_ask_dollars: "0.44",
							},
						],
					},
					{
						// Event rules say KDAL while market rules say KDFW -> fail closed!
						event_ticker: "KXHIGHTDAL-26DEC29",
						rules_primary: "Highest temperature at Dallas Love Field.",
						markets: [
							{
								rules_primary:
									"Highest temperature at Dallas/Fort Worth International Airport (KDFW).",
								strike_type: "between",
								floor_strike: 60,
								cap_strike: 61,
								yes_bid_dollars: "0.40",
								yes_ask_dollars: "0.44",
							},
						],
					},
					{
						// Duplicate (lo, hi) in one event -> fail closed (reject entire event)!
						event_ticker: "KXHIGHTDAL-26DEC28",
						rules_primary:
							"Highest temperature at Dallas/Fort Worth International Airport (KDFW).",
						markets: [
							{
								strike_type: "less_or_equal",
								cap_strike: 59,
								yes_bid_dollars: "0.20",
								yes_ask_dollars: "0.24",
							},
							{
								strike_type: "less_or_equal",
								cap_strike: 59,
								yes_bid_dollars: "0.21",
								yes_ask_dollars: "0.23",
							},
						],
					},
					{
						event_ticker: "KXHIGHTDAL-26DEC30",
						markets: [
							{
								strike_type: "between",
								floor_strike: 60,
								cap_strike: 61,
								yes_bid_dollars: "0.40",
								yes_ask_dollars: "0.44",
							},
						],
					},
					{
						event_ticker: "KXHIGHTDAL-27JAN01",
						rules_primary:
							"Highest temperature at Dallas/Fort Worth International Airport (KDFW).",
						markets: [
							{
								strike_type: "less_or_equal",
								cap_strike: 59,
								yes_bid_dollars: "0.20",
								yes_ask_dollars: "0.24",
							},
							{
								// Spread > 0.18 dropped
								strike_type: "between",
								floor_strike: 60,
								cap_strike: 61,
								yes_bid_dollars: "0.20",
								yes_ask_dollars: "0.39",
							},
							{
								// Crossed ask < bid dropped
								strike_type: "between",
								floor_strike: 62,
								cap_strike: 63,
								yes_bid_dollars: "0.50",
								yes_ask_dollars: "0.48",
							},
							{
								// Legacy cents fallback accepted
								strike_type: "between",
								floor_strike: 64,
								cap_strike: 65,
								yes_bid: 30,
								yes_ask: 36,
							},
							{
								// Exact 0.18 spread boundary accepted
								strike_type: "greater_or_equal",
								floor_strike: 66,
								yes_bid_dollars: "0.40",
								yes_ask_dollars: "0.58",
							},
						],
					},
				],
			},
		});

		expect(res.rejectedMismatchCount).toBe(4);
		expect(res.matchedEvents).toBe(1);
		const ladder = res.ladders[0];
		expect(ladder?.localDateIso).toBe("2027-01-01");
		expect(ladder?.brackets).toHaveLength(3);
		expect(ladder?.brackets[0]?.lo).toBeNull();
		expect(ladder?.brackets[0]?.hi).toBe(59);
		expect(ladder?.brackets[0]?.mid).toBeCloseTo(0.22, 6);
		expect(ladder?.brackets[0]?.halfSpread).toBeCloseTo(0.02, 6);
		expect(ladder?.brackets[1]?.lo).toBe(64);
		expect(ladder?.brackets[1]?.hi).toBe(65);
		expect(ladder?.brackets[1]?.mid).toBeCloseTo(0.33, 6);
		expect(ladder?.brackets[1]?.halfSpread).toBeCloseTo(0.03, 6);
		expect(ladder?.brackets[2]?.lo).toBe(66);
		expect(ladder?.brackets[2]?.hi).toBeNull();
		expect(ladder?.brackets[2]?.mid).toBeCloseTo(0.49, 6);
		expect(ladder?.brackets[2]?.halfSpread).toBeCloseTo(0.09, 6);
	});

	it("formats station local date ISO from dayStartUtcMs and parses Kalshi strike_date fallback", () => {
		// 2026-12-31 00:00 EST = 2026-12-31T05:00:00Z
		expect(
			formatStationLocalDateIso(Date.parse("2026-12-31T05:00:00Z"), "KMIA"),
		).toBe("2026-12-31");
		expect(
			parseKalshiEventLocalDateIso({
				eventTicker: "KXHIGHMIA-26DEC31",
				stationIcao: "KMIA",
			}),
		).toBe("2026-12-31");
		expect(
			parseKalshiEventLocalDateIso({
				eventTicker: "KXHIGHMIA-CUSTOM",
				strikeDate: "2027-01-01T04:59:00Z",
				stationIcao: "KMIA",
			}),
		).toBe("2026-12-31");
	});
});

describe("createKalshiWeatherFeed pacing, backoff, bounds, and lifecycle", () => {
	it("emits subscribe_rejected warning when station is unsupported or dayStartUtcMs is invalid", async () => {
		const { logger, warn } = createTestLogger();
		const fetchFn = vi.fn();
		const feed = createKalshiWeatherFeed({
			logger,
			fetchFn: fetchFn as typeof fetch,
		});
		const badStation = feed.subscribe(
			{
				stationIcao: "KDAL",
				temperatureMode: "daily_high",
				dayStartUtcMs: Date.parse("2026-12-31T06:00:00Z"),
			},
			() => {},
		);
		expect(badStation.seriesTicker).toBeNull();
		expect(badStation.current()).toBeNull();
		expect(warn[0]?.fields).toMatchObject({
			phase: "subscribe_rejected",
			station_icao: "KDAL",
			temperature_mode: "daily_high",
			series_ticker: null,
		});
		const badDate = feed.subscribe(
			{
				stationIcao: "KMIA",
				temperatureMode: "daily_high",
				dayStartUtcMs: Number.NaN,
			},
			() => {},
		);
		expect(badDate.localDateIso).toBeNull();
		expect(warn[1]?.fields).toMatchObject({
			phase: "subscribe_rejected",
			station_icao: "KMIA",
			series_ticker: "KXHIGHMIA",
			local_date_iso: null,
		});
		expect(fetchFn).not.toHaveBeenCalled();
		feed.close();
	});

	it("matches Dallas (CLIDFW) for KDFW and rejects Dallas (CLIDFW) for KDAL", () => {
		const payload = {
			events: [
				{
					event_ticker: "KXHIGHTDAL-27JAN01",
					markets: [
						{
							rules_primary:
								"If the maximum temperature recorded at Dallas (CLIDFW) for Jan 1, 2027, is less than 60° fahrenheit according to The Weather Company, then the market resolves to Yes.",
							strike_type: "less",
							cap_strike: 60,
							yes_bid_dollars: "0.40",
							yes_ask_dollars: "0.44",
						},
					],
				},
			],
		};
		const ok = parseKalshiWeatherEventsResponse({
			body: payload,
			seriesTicker: "KXHIGHTDAL",
			stationIcao: "KDFW",
			temperatureMode: "daily_high",
			receiptAtMs: 1_767_200_000_000,
		});
		expect(ok.matchedEvents).toBe(1);
		expect(ok.rejectedMismatchCount).toBe(0);
		const mismatch = parseKalshiWeatherEventsResponse({
			body: payload,
			seriesTicker: "KXHIGHTDAL",
			stationIcao: "KDAL",
			temperatureMode: "daily_high",
			receiptAtMs: 1_767_200_000_000,
		});
		expect(mismatch.matchedEvents).toBe(0);
		expect(mismatch.rejectedMismatchCount).toBe(1);
	});

	it("enforces >=850ms spacing across series, lazy starts, backs off on 429 Retry-After, and rejects >2 MiB bodies", async () => {
		vi.useFakeTimers();
		let clockMs = Date.parse("2026-12-31T14:00:00Z");
		vi.setSystemTime(clockMs);
		const sleepCalls: number[] = [];
		const urls: string[] = [];
		let callCount = 0;

		const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
			urls.push(String(input));
			callCount += 1;
			if (callCount === 1) {
				return makeJsonResponse(
					{
						events: [
							{
								event_ticker: "KXHIGHMIA-26DEC31",
								markets: [
									{
										rules_primary:
											"Highest temperature at Miami International Airport (KMIA).",
										strike_type: "less_or_equal",
										cap_strike: 74,
										yes_bid_dollars: "0.20",
										yes_ask_dollars: "0.24",
									},
									{
										rules_primary:
											"Highest temperature at Miami International Airport (KMIA).",
										strike_type: "between",
										floor_strike: 75,
										cap_strike: 76,
										yes_bid_dollars: "0.48",
										yes_ask_dollars: "0.52",
									},
									{
										rules_primary:
											"Highest temperature at Miami International Airport (KMIA).",
										strike_type: "greater_or_equal",
										floor_strike: 77,
										yes_bid_dollars: "0.26",
										yes_ask_dollars: "0.30",
									},
								],
							},
						],
					},
					{ status: 200 },
				);
			}
			if (callCount === 2) {
				return makeJsonResponse(
					{},
					{ status: 429, headers: { "retry-after": "5" } },
				);
			}
			return new Response("x".repeat(64), {
				status: 200,
				headers: {
					"content-length": String(KALSHI_WEATHER_MAX_RESPONSE_BYTES + 1),
				},
			});
		});

		const { logger, info, warn } = createTestLogger();
		const feed = createKalshiWeatherFeed({
			logger,
			fetchFn: fetchFn as typeof fetch,
			now: () => clockMs,
			sleepFn: async (ms) => {
				sleepCalls.push(ms);
				clockMs += ms;
			},
		});

		// Lazy start: zero requests before subscribe.
		expect(fetchFn).not.toHaveBeenCalled();

		const miaUpdates: number[] = [];
		const subMia = feed.subscribe(
			{
				stationIcao: "KMIA",
				temperatureMode: "daily_high",
				dayStartUtcMs: Date.parse("2026-12-31T05:00:00Z"),
			},
			(ts) => miaUpdates.push(ts),
		);
		const subLax = feed.subscribe(
			{
				stationIcao: "KLAX",
				temperatureMode: "daily_high",
				dayStartUtcMs: Date.parse("2026-12-31T08:00:00Z"),
			},
			() => {},
		);

		await vi.advanceTimersByTimeAsync(10);
		expect(fetchFn).toHaveBeenCalledTimes(2);
		expect(urls[0]).toContain("series_ticker=KXHIGHMIA");
		expect(urls[1]).toContain("series_ticker=KXHIGHLAX");
		expect(sleepCalls[0]).toBeGreaterThanOrEqual(
			KALSHI_WEATHER_MIN_REQUEST_SPACING_MS,
		);
		expect(miaUpdates).toHaveLength(1);
		expect(subMia.current()?.brackets).toHaveLength(3);
		expect(subLax.current()).toBeNull();
		expect(info[0]?.fields).toMatchObject({
			series_count: 2,
			http_status: 200,
			error_code: null,
			r429: 0,
			matched_events: 1,
			rejected_mismatch_count: 0,
			local_dates: ["2026-12-31"],
		});
		expect(warn[0]?.fields).toMatchObject({
			http_status: 429,
			error_code: "rate_limited",
			r429: 1,
		});

		// Advance past 5s Retry-After for KLAX -> bounded >2 MiB response rejected.
		clockMs += 5_100;
		await vi.advanceTimersByTimeAsync(5_100);
		expect(fetchFn).toHaveBeenCalledTimes(3);
		expect(warn[1]?.fields).toMatchObject({
			http_status: 200,
			error_code: "response_too_large",
		});

		// Unsubscribing all stops further polling (empty close).
		subMia.stop();
		subLax.stop();
		clockMs += 120_000;
		await vi.advanceTimersByTimeAsync(120_000);
		expect(fetchFn).toHaveBeenCalledTimes(3);
		feed.close();
	});

	it("applies host-level 429 cooldown across all series and floors Retry-After: 0 at minSpacingMs", async () => {
		vi.useFakeTimers();
		let clockMs = Date.parse("2026-12-31T14:00:00Z");
		vi.setSystemTime(clockMs);
		const fetchFn = vi.fn(async () =>
			makeJsonResponse({}, { status: 429, headers: { "retry-after": "0" } }),
		);
		const { logger } = createTestLogger();
		const feed = createKalshiWeatherFeed({
			logger,
			fetchFn: fetchFn as typeof fetch,
			now: () => clockMs,
			sleepFn: async (ms) => {
				clockMs += ms;
			},
		});
		const subMia = feed.subscribe(
			{
				stationIcao: "KMIA",
				temperatureMode: "daily_high",
				dayStartUtcMs: Date.parse("2026-12-31T05:00:00Z"),
			},
			() => {},
		);
		const subLax = feed.subscribe(
			{
				stationIcao: "KLAX",
				temperatureMode: "daily_high",
				dayStartUtcMs: Date.parse("2026-12-31T08:00:00Z"),
			},
			() => {},
		);
		await vi.advanceTimersByTimeAsync(10);
		// First 429 pauses the entire host (KLAX must NOT fire immediately!).
		expect(fetchFn).toHaveBeenCalledTimes(1);
		// Advancing less than minSpacingMs (850ms) stays paused.
		clockMs += 500;
		await vi.advanceTimersByTimeAsync(500);
		expect(fetchFn).toHaveBeenCalledTimes(1);
		// Advancing past minSpacingMs allows next request.
		clockMs += 400;
		await vi.advanceTimersByTimeAsync(400);
		expect(fetchFn).toHaveBeenCalledTimes(2);
		subMia.stop();
		subLax.stop();
		feed.close();
	});
});
