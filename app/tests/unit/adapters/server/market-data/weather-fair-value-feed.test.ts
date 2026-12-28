// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/adapters/server/market-data/weather-fair-value-feed`
 * Purpose: Unit tests for `weather-fair-value-feed.ts` (license gate,
 *   lazy empty-closed lifecycle, Open-Meteo JSON suffix parsing, `meta.json`
 *   gating, `stationinfo` caching, isolated HTTP 429 `Retry-After` backoff,
 *   partial model degradation, glitch filter, secret-free logs) and
 *   `composite-fair-value-feed.ts` (single-port routing, malformed weather
 *   URL isolation, `kalshiPort: null` fail-closed, cold recovery).
 * Links: app/src/adapters/server/market-data/weather-fair-value-feed.ts,
 *   app/src/adapters/server/market-data/composite-fair-value-feed.ts,
 *   work/items/task.1791071409
 * @internal
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCompositeFairValueFeed } from "@/adapters/server/market-data/composite-fair-value-feed";
import { createWeatherFairValueFeed } from "@/adapters/server/market-data/weather-fair-value-feed";
import type {
	MarketMakerExternalFairFact,
	MarketMakerExternalFairMarketInfo,
	MarketMakerExternalFairPort,
} from "@/features/algorithms/market-maker/runtime";

const HOUR_MS = 3_600_000;
const DAY_START_MS = Date.parse("2026-12-28T23:00:00Z"); // LIMC 2026-12-29 00:00 CET
const RESOLUTION_URL =
	"https://aviationweather.gov/api/data/metar?ids=LIMC&format=raw&date=2026-12-30T02:00:00Z&hours=30";

function makeLogger() {
	const logs: Array<{ level: "info" | "warn"; obj: Record<string, unknown> }> =
		[];
	return {
		logs,
		info(obj: Record<string, unknown>) {
			logs.push({ level: "info", obj });
		},
		warn(obj: Record<string, unknown>) {
			logs.push({ level: "warn", obj });
		},
	};
}

function makeWeatherMarket(
	overrides?: Partial<MarketMakerExternalFairMarketInfo>,
): MarketMakerExternalFairMarketInfo {
	return {
		conditionId: "0xweather1",
		eventSlug: "highest-temperature-in-milan-on-december-29-2026",
		sportsMarketType: null,
		outcomes: ["Yes", "No"],
		gameStartMs: null,
		resolutionSource: RESOLUTION_URL,
		groupItemTitle: "10°C or higher",
		question: "Will the highest temperature in Milan be 10°C or higher?",
		...overrides,
	};
}

function makeHourlyIsoTimes(startMs: number, count: number): string[] {
	return Array.from({ length: count }, (_, idx) =>
		new Date(startMs + idx * HOUR_MS).toISOString().slice(0, 16),
	);
}

function jsonResponse(body: unknown, status = 200, headers?: HeadersInit) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			...(headers ?? {}),
		},
	});
}

async function flushMicrotasks(turns = 100): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

afterEach(() => {
	vi.useRealTimers();
});

describe("createWeatherFairValueFeed", () => {
	it("fails closed with disabled_license_gate across missing, blank, and prod/live free-tier configs", async () => {
		const fetchFn = vi.fn();

		// 1. Neither apiKey nor allowNonCommercialFreeTier
		const log1 = makeLogger();
		const feed1 = createWeatherFairValueFeed({
			logger: log1,
			fetchFn: fetchFn as unknown as typeof fetch,
		});
		expect(feed1.getState()).toBe("disabled");
		expect(log1.logs[0]?.obj.error_code).toBe("disabled_license_gate");
		feed1.register("0x1", makeWeatherMarket(), () => {});

		// 2. Blank/whitespace apiKey with allowNonCommercialFreeTier: true (ZERO silent fallback)
		const log2 = makeLogger();
		const feed2 = createWeatherFairValueFeed({
			apiKey: "   ",
			allowNonCommercialFreeTier: true,
			isProductionOrLive: false,
			logger: log2,
			fetchFn: fetchFn as unknown as typeof fetch,
		});
		expect(feed2.getState()).toBe("disabled");
		expect(log2.logs[0]?.obj.error_code).toBe("disabled_license_gate");
		feed2.register("0x2", makeWeatherMarket(), () => {});

		// 3. Free tier with isProductionOrLive omitted (defaults to true)
		const log3 = makeLogger();
		const feed3 = createWeatherFairValueFeed({
			allowNonCommercialFreeTier: true,
			logger: log3,
			fetchFn: fetchFn as unknown as typeof fetch,
		});
		expect(feed3.getState()).toBe("disabled");
		expect(log3.logs[0]?.obj.error_code).toBe("disabled_license_gate");
		feed3.register("0x3", makeWeatherMarket(), () => {});

		// 4. Free tier with explicit isProductionOrLive: true
		const log4 = makeLogger();
		const feed4 = createWeatherFairValueFeed({
			allowNonCommercialFreeTier: true,
			isProductionOrLive: true,
			logger: log4,
			fetchFn: fetchFn as unknown as typeof fetch,
		});
		expect(feed4.getState()).toBe("disabled");
		expect(log4.logs[0]?.obj.error_code).toBe("disabled_license_gate");
		feed4.register("0x4", makeWeatherMarket(), () => {});

		await flushMicrotasks();
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("stays lazy before registration, parses exact Open-Meteo suffixes, gates ensemble on meta.json, caches stationinfo, and clears on empty stop", async () => {
		vi.useFakeTimers();
		let nowMs = DAY_START_MS + 2 * HOUR_MS;
		vi.setSystemTime(nowMs);

		let gfsInitSec = Math.floor((DAY_START_MS - 4 * HOUR_MS) / 1_000);
		let gfsAvailSec = Math.floor((DAY_START_MS - 1 * HOUR_MS) / 1_000);
		const ecmwfInitSec = Math.floor((DAY_START_MS - 5 * HOUR_MS) / 1_000);
		const ecmwfAvailSec = Math.floor((DAY_START_MS - 2 * HOUR_MS) / 1_000);
		const iconInitSec = Math.floor((DAY_START_MS - 3 * HOUR_MS) / 1_000);
		const iconAvailSec = Math.floor((DAY_START_MS - 1 * HOUR_MS) / 1_000);
		let stationInfoCalls = 0;
		let gfsEnsCalls = 0;
		let ecmwfEnsCalls = 0;
		let iconEnsCalls = 0;

		const hourlyTimes = makeHourlyIsoTimes(DAY_START_MS, 24);
		const fetchFn = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/stationinfo")) {
				stationInfoCalls += 1;
				return jsonResponse([
					{ icaoId: "LIMC", lat: 45.63, lon: 8.72, elev: 234 },
				]);
			}
			if (url.includes("/metar?")) {
				return jsonResponse([
					{
						icaoId: "LIMC",
						obsTime: Math.floor((nowMs - 10 * 60_000) / 1_000),
						metarType: "METAR",
						rawOb: "METAR LIMC 290050Z 08/05 RMK AO2 T00800050",
					},
					// Single >5.0°C glitch report must be ignored.
					{
						icaoId: "LIMC",
						obsTime: Math.floor((nowMs - 5 * 60_000) / 1_000),
						metarType: "METAR",
						rawOb: "METAR LIMC 290055Z 19/05 RMK AO2 T01900050",
					},
					{
						icaoId: "LIMC",
						obsTime: Math.floor((nowMs - 2 * 60_000) / 1_000),
						metarType: "METAR",
						rawOb: "METAR LIMC 290058Z 08/05 RMK AO2 T00800050",
					},
				]);
			}
			if (url.includes("ncep_gefs025/static/meta.json")) {
				return jsonResponse({
					last_run_initialisation_time: gfsInitSec,
					last_run_availability_time: gfsAvailSec,
				});
			}
			if (url.includes("ecmwf_ifs025_ensemble/static/meta.json")) {
				return jsonResponse({
					last_run_initialisation_time: ecmwfInitSec,
					last_run_availability_time: ecmwfAvailSec,
				});
			}
			if (url.includes("dwd_icon_eps/static/meta.json")) {
				return jsonResponse({
					last_run_initialisation_time: iconInitSec,
					last_run_availability_time: iconAvailSec,
				});
			}
			if (url.includes("/v1/ensemble")) {
				if (url.includes("models=gfs_seamless")) {
					gfsEnsCalls += 1;
					return jsonResponse({
						hourly: {
							time: hourlyTimes,
							temperature_2m_ncep_gefs_seamless: hourlyTimes.map(() => 10.0),
							temperature_2m_member01_ncep_gefs_seamless: hourlyTimes.map(
								() => 10.5,
							),
						},
					});
				}
				if (url.includes("models=ecmwf_ifs025")) {
					ecmwfEnsCalls += 1;
					return jsonResponse({
						hourly: {
							time: hourlyTimes,
							temperature_2m_ecmwf_ifs025_ensemble: hourlyTimes.map(() => 9.8),
							temperature_2m_member01_ecmwf_ifs025_ensemble: hourlyTimes.map(
								() => 10.2,
							),
						},
					});
				}
				if (url.includes("models=icon_seamless")) {
					iconEnsCalls += 1;
					return jsonResponse({
						hourly: {
							time: hourlyTimes,
							temperature_2m_icon_seamless_eps: hourlyTimes.map(() => 10.0),
							temperature_2m_member01_icon_seamless_eps: hourlyTimes.map(
								() => 10.1,
							),
						},
					});
				}
			}
			throw new Error(`unexpected URL: ${url}`);
		});

		const logger = makeLogger();
		const feed = createWeatherFairValueFeed({
			apiKey: "super-secret-open-meteo-key",
			isProductionOrLive: true,
			models: ["gfs_seamless", "ecmwf_ifs025", "icon_seamless"],
			logger,
			fetchFn: fetchFn as unknown as typeof fetch,
			registerCoalesceMs: 0,
			metarPollMs: 60_000,
			metaPollMs: 900_000,
			now: () => nowMs,
		});

		expect(fetchFn).not.toHaveBeenCalled();

		const updates: number[] = [];
		const sub = feed.register("0xMilan", makeWeatherMarket(), (ts) => {
			updates.push(ts);
		});
		await flushMicrotasks();

		expect(stationInfoCalls).toBe(1);
		expect(gfsEnsCalls).toBe(1);
		expect(ecmwfEnsCalls).toBe(1);
		expect(iconEnsCalls).toBe(1);
		expect(feed.getState()).toBe("live");
		expect(updates.length).toBeGreaterThanOrEqual(1);

		const fact = sub.current();
		expect(fact).not.toBeNull();
		expect(fact?.sourceId).toBe(
			"open_meteo_ensemble:ecmwf_ifs025+gfs_seamless+icon_seamless+awc_metar",
		);
		expect(fact?.observedAtMs).toBe(ecmwfAvailSec * 1_000);
		// Glitch 19°C ignored, so 10°C or higher is NOT deterministically 1.0 (stays ~0.62)
		expect(fact?.pStar ?? 1).toBeLessThan(0.95);

		// Secret-free logs assertion
		const serializedLogs = JSON.stringify(logger.logs);
		expect(serializedLogs).not.toContain("super-secret-open-meteo-key");
		expect(serializedLogs).not.toContain("apikey=");

		// Next meta poll with unchanged init time must NOT refetch ensemble
		nowMs += 900_000;
		await vi.advanceTimersByTimeAsync(900_000);
		await flushMicrotasks();
		expect(stationInfoCalls).toBe(1);
		expect(gfsEnsCalls).toBe(1);
		expect(ecmwfEnsCalls).toBe(1);
		expect(iconEnsCalls).toBe(1);

		// Advancing gfs_seamless init time refetches ONLY gfs_seamless
		gfsInitSec += 21_600;
		gfsAvailSec += 21_600;
		nowMs += 900_000;
		await vi.advanceTimersByTimeAsync(900_000);
		await flushMicrotasks();
		expect(gfsEnsCalls).toBe(2);
		expect(ecmwfEnsCalls).toBe(1);
		expect(iconEnsCalls).toBe(1);

		// Stopping last subscription clears timers & caches
		sub.stop();
		expect(feed.getState()).toBe("disabled");
		const callsAfterStop = fetchFn.mock.calls.length;
		nowMs += 1_800_000;
		await vi.advanceTimersByTimeAsync(1_800_000);
		await flushMicrotasks();
		expect(fetchFn.mock.calls.length).toBe(callsAfterStop);
		feed.close();
	});

	it("isolates HTTP 429 Retry-After backoff per upstream and degrades cleanly to single model", async () => {
		vi.useFakeTimers();
		let nowMs = DAY_START_MS + 2 * HOUR_MS;
		vi.setSystemTime(nowMs);
		const hourlyTimes = makeHourlyIsoTimes(DAY_START_MS, 24);
		let metarCalls = 0;
		let ecmwfMetaCalls = 0;
		let gfsMetaCalls = 0;

		const fetchFn = vi.fn(async (input: string | URL | Request) => {
			const url = String(input);
			if (url.includes("/stationinfo")) {
				return jsonResponse([
					{ icaoId: "LIMC", lat: 45.63, lon: 8.72, elev: 234 },
				]);
			}
			if (url.includes("/metar?")) {
				metarCalls += 1;
				return jsonResponse([
					{
						icaoId: "LIMC",
						obsTime: Math.floor((nowMs - 5 * 60_000) / 1_000),
						metarType: "METAR",
						rawOb: "METAR LIMC 290055Z 07/04 RMK AO2 T00700040",
					},
				]);
			}
			if (url.includes("ecmwf_ifs025_ensemble/static/meta.json")) {
				ecmwfMetaCalls += 1;
				return jsonResponse({ error: "rate limited" }, 429, {
					"Retry-After": "120",
				});
			}
			if (url.includes("ncep_gefs025/static/meta.json")) {
				gfsMetaCalls += 1;
				return jsonResponse({
					last_run_initialisation_time: Math.floor(
						(DAY_START_MS - 4 * HOUR_MS) / 1_000,
					),
					last_run_availability_time: Math.floor(
						(DAY_START_MS - 1 * HOUR_MS) / 1_000,
					),
				});
			}
			if (url.includes("/v1/ensemble") && url.includes("models=gfs_seamless")) {
				return jsonResponse({
					hourly: {
						time: hourlyTimes,
						temperature_2m_ncep_gefs_seamless: hourlyTimes.map(() => 10.0),
					},
				});
			}
			throw new Error(`unexpected URL: ${url}`);
		});

		const logger = makeLogger();
		const feed = createWeatherFairValueFeed({
			allowNonCommercialFreeTier: true,
			isProductionOrLive: false,
			models: ["gfs_seamless", "ecmwf_ifs025"],
			logger,
			fetchFn: fetchFn as unknown as typeof fetch,
			registerCoalesceMs: 0,
			metarPollMs: 60_000,
			metaPollMs: 900_000,
			now: () => nowMs,
			random: () => 0,
		});

		const sub = feed.register("0xMilan", makeWeatherMarket(), () => {});
		await flushMicrotasks();

		const fact = sub.current();
		expect(fact?.sourceId).toBe("open_meteo_ensemble:gfs_seamless+awc_metar");
		expect(
			logger.logs.some((l) => l.obj.error_code === "ensemble_rate_limited"),
		).toBe(true);
		expect(ecmwfMetaCalls).toBe(1);
		expect(gfsMetaCalls).toBe(1);
		expect(metarCalls).toBe(1);

		// METAR still polls on its own 60s cadence while NWP respects Retry-After: 120s
		nowMs += 60_000;
		await vi.advanceTimersByTimeAsync(60_000);
		await flushMicrotasks();
		expect(metarCalls).toBe(2);
		expect(ecmwfMetaCalls).toBe(1);
		expect(gfsMetaCalls).toBe(1);

		sub.stop();
		feed.close();
	});
});

describe("createCompositeFairValueFeed", () => {
	function makeStubPort(fact: MarketMakerExternalFairFact | null): {
		port: MarketMakerExternalFairPort & { getState(): "live" | "disabled" };
		registered: Array<{
			cid: string;
			market: MarketMakerExternalFairMarketInfo | null;
		}>;
		stopped: number;
	} {
		const state = {
			registered: [] as Array<{
				cid: string;
				market: MarketMakerExternalFairMarketInfo | null;
			}>,
			stopped: 0,
		};
		return {
			registered: state.registered,
			get stopped() {
				return state.stopped;
			},
			port: {
				getState: () => (fact ? "live" : "disabled"),
				register(cid, market) {
					state.registered.push({ cid, market });
					return {
						current: () => fact,
						stop: () => {
							state.stopped += 1;
						},
					};
				},
			},
		};
	}

	it("routes valid and malformed aviationweather.gov markets strictly to weatherPort and sports to kalshiPort", () => {
		const weatherFact: MarketMakerExternalFairFact = {
			pStar: 0.42,
			sigmaModel: 0.25,
			observedAtMs: 1000,
			sourceId: "open_meteo_ensemble:gfs_seamless+awc_metar",
		};
		const kalshiFact: MarketMakerExternalFairFact = {
			pStar: 0.61,
			sigmaModel: null,
			observedAtMs: 2000,
			sourceId: "kalshi_orderbook:orderbook_delta",
		};
		const weather = makeStubPort(weatherFact);
		const kalshi = makeStubPort(kalshiFact);
		const composite = createCompositeFairValueFeed({
			weatherPort: weather.port,
			kalshiPort: kalshi.port,
		});

		const wSub = composite.register("0xW", makeWeatherMarket(), () => {});
		expect(wSub.current()).toEqual(weatherFact);
		expect(weather.registered).toHaveLength(1);
		expect(kalshi.registered).toHaveLength(0);

		// Malformed aviationweather.gov URL must STILL route to weatherPort, never Kalshi.
		const malformedSub = composite.register(
			"0xBadWeather",
			makeWeatherMarket({
				conditionId: "0xbadweather",
				resolutionSource: "https://aviationweather.gov/api/data/metar?ids=BAD",
			}),
			() => {},
		);
		expect(malformedSub.current()).toEqual(weatherFact);
		expect(weather.registered).toHaveLength(2);
		expect(kalshi.registered).toHaveLength(0);

		const sportsMarket: MarketMakerExternalFairMarketInfo = {
			conditionId: "0xsports",
			eventSlug: "nfl-buf-kc-2026-12-28",
			sportsMarketType: "moneyline",
			outcomes: ["BUF", "KC"],
			gameStartMs: 1000,
		};
		const sSub = composite.register("0xSports", sportsMarket, () => {});
		expect(sSub.current()).toEqual(kalshiFact);
		expect(kalshi.registered).toHaveLength(1);

		wSub.stop();
		malformedSub.stop();
		sSub.stop();
		expect(weather.stopped).toBe(2);
		expect(kalshi.stopped).toBe(1);
	});

	it("fails closed with non_weather_market when kalshiPort is null and resolves market === null before delegating", async () => {
		const weather = makeStubPort({
			pStar: 0.55,
			sigmaModel: 0.2,
			observedAtMs: 5000,
			sourceId: "open_meteo_ensemble:gfs_seamless+awc_metar",
		});
		const logger = makeLogger();
		const resolveMarket = vi.fn(async (cid: string) =>
			cid === "0xrecovered" ? makeWeatherMarket({ conditionId: cid }) : null,
		);
		const composite = createCompositeFairValueFeed({
			kalshiPort: null,
			weatherPort: weather.port,
			resolveMarket,
			logger,
		});

		const sportsSub = composite.register(
			"0xSports",
			{
				conditionId: "0xsports",
				eventSlug: "nba-lal-bos-2026-12-28",
				sportsMarketType: "moneyline",
				outcomes: ["LAL", "BOS"],
				gameStartMs: 1000,
			},
			() => {},
		);
		expect(sportsSub.current()).toBeNull();
		expect(weather.registered).toHaveLength(0);
		expect(
			logger.logs.some((l) => l.obj.error_code === "non_weather_market"),
		).toBe(true);

		const recSub = composite.register("0xRecovered", null, () => {});
		expect(recSub.current()).toBeNull();
		await flushMicrotasks();
		expect(resolveMarket).toHaveBeenCalledWith("0xrecovered");
		expect(weather.registered).toHaveLength(1);
		expect(recSub.current()?.pStar).toBe(0.55);

		recSub.stop();
		expect(weather.stopped).toBe(1);
	});
});
