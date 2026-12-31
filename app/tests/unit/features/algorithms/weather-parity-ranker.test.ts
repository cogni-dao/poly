// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	DEFAULT_WEATHER_PARITY_ALLOWED_ICAOS,
	DEFAULT_WEATHER_PARITY_BLOCKED_ICAOS,
	rankExactIcaoWeatherMarkets,
	rankWeatherParityAtVersion,
	resolveWeatherParityRankerVersion,
	WEATHER_PARITY_RANKER_ABSENT_VERSION,
	WEATHER_PARITY_RANKER_CONFIG,
	WEATHER_PARITY_RANKER_SELECTOR_ID,
	WEATHER_PARITY_RANKER_VERSION,
	type WeatherParityCandidateInput,
	type WeatherParityRankRequest,
} from "@/features/algorithms/selectors";

const BASE_NOW_MS = Date.UTC(2026, 11, 31, 14, 0, 0);

const EXPECTED_ALLOWED_15 = [
	"KATL",
	"KAUS",
	"KBOS",
	"KDCA",
	"KDEN",
	"KDFW",
	"KHOU",
	"KLAS",
	"KLAX",
	"KMIA",
	"KMSP",
	"KPHL",
	"KPHX",
	"KSEA",
	"KSFO",
];

function makeCandidate(
	overrides: Partial<WeatherParityCandidateInput> = {},
): WeatherParityCandidateInput {
	return {
		conditionId: "cond-1",
		eventId: "ev-kaus-1",
		eventSlug: "highest-temperature-in-austin-on-december-31-2026",
		stationIcao: "KAUS",
		temperatureMode: "daily_high",
		bracketLabel: "70-71°F",
		unit: "F",
		bracketMinInclusive: 70,
		bracketMaxInclusive: 71,
		yesTokenId: "yes-1",
		noTokenId: "no-1",
		tickSize: 0.01,
		minOrderShares: 5,
		closed: false,
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		dayEndUtcMs: BASE_NOW_MS + 24 * 3_600_000,
		...overrides,
	};
}

function makeRequest(
	overrides: Partial<WeatherParityRankRequest> = {},
): WeatherParityRankRequest {
	return {
		markets: [makeCandidate()],
		held: [],
		nowMs: BASE_NOW_MS,
		scanComplete: true,
		liveSlots: 16,
		paperSlots: 16,
		...overrides,
	};
}

describe("weather-parity-ranker/exact-icao", () => {
	it("admits all 15 exact-ICAO US stations and hard-rejects blocked and non-US stations", () => {
		expect(WEATHER_PARITY_RANKER_SELECTOR_ID).toBe("weather-parity-ranker");
		expect(WEATHER_PARITY_RANKER_VERSION).toBe(
			"weather-parity-ranker/exact-icao",
		);
		expect([...DEFAULT_WEATHER_PARITY_ALLOWED_ICAOS]).toEqual(
			EXPECTED_ALLOWED_15,
		);
		expect([...DEFAULT_WEATHER_PARITY_BLOCKED_ICAOS]).toEqual([
			"KLGA",
			"KMDW",
			"KNYC",
			"KORD",
			"MMMX",
			"ZGSZ",
		]);

		const allowedMarkets = EXPECTED_ALLOWED_15.map((icao, idx) =>
			makeCandidate({
				conditionId: `cond-ok-${String(idx).padStart(2, "0")}`,
				eventId: `ev-${icao}`,
				stationIcao: icao,
				temperatureMode: idx % 2 === 0 ? "daily_high" : "daily_low",
			}),
		);
		const blockedMarkets = ["KLGA", "KNYC", "KORD", "KMDW", "MMMX", "ZGSZ"].map(
			(icao, idx) =>
				makeCandidate({
					conditionId: `cond-blk-${idx}`,
					eventId: `ev-blk-${icao}`,
					stationIcao: icao,
				}),
		);
		const unknownMarkets = ["LIMC", "EGLC", "CYYZ", "ZZZZ"].map((icao, idx) =>
			makeCandidate({
				conditionId: `cond-unk-${idx}`,
				eventId: `ev-unk-${icao}`,
				stationIcao: icao,
			}),
		);

		const res = rankExactIcaoWeatherMarkets(
			makeRequest({
				markets: [...allowedMarkets, ...blockedMarkets, ...unknownMarkets],
				liveSlots: 32,
				paperSlots: 0,
			}),
		);
		expect(res.ranked).toHaveLength(15);
		expect(res.ranked.map((r) => r.stationIcao).sort()).toEqual(
			EXPECTED_ALLOWED_15,
		);
		expect(res.excludedByReason.blocked_icao).toBe(6);
		expect(res.excludedByReason.unverified_icao).toBe(4);
	});

	it("enforces pre-lock minHours (daily_high > 12h, daily_low > 18h), <= 52h max, wide_spread > 18c, unit F, and temperature modes", () => {
		const res = rankExactIcaoWeatherMarkets(
			makeRequest({
				markets: [
					makeCandidate({
						conditionId: "expired",
						dayEndUtcMs: BASE_NOW_MS,
					}),
					makeCandidate({
						conditionId: "past",
						dayEndUtcMs: BASE_NOW_MS - 1_000,
					}),
					makeCandidate({
						conditionId: "high-post-lock-12h",
						temperatureMode: "daily_high",
						dayEndUtcMs: BASE_NOW_MS + 12 * 3_600_000,
					}),
					makeCandidate({
						conditionId: "low-post-lock-18h",
						temperatureMode: "daily_low",
						dayEndUtcMs: BASE_NOW_MS + 18 * 3_600_000,
					}),
					makeCandidate({
						conditionId: "too-far",
						dayEndUtcMs: BASE_NOW_MS + 52.001 * 3_600_000,
					}),
					makeCandidate({
						conditionId: "high-ok-13h",
						temperatureMode: "daily_high",
						dayEndUtcMs: BASE_NOW_MS + 13 * 3_600_000,
						spreadCents: 18,
					}),
					makeCandidate({
						conditionId: "low-ok-19h",
						temperatureMode: "daily_low",
						dayEndUtcMs: BASE_NOW_MS + 19 * 3_600_000,
						spreadCents: null,
					}),
					makeCandidate({
						conditionId: "pre-day",
						dayEndUtcMs: BASE_NOW_MS + 36 * 3_600_000,
					}),
					makeCandidate({
						conditionId: "edge-max",
						dayEndUtcMs: BASE_NOW_MS + 52 * 3_600_000,
					}),
					makeCandidate({
						conditionId: "too-wide",
						dayEndUtcMs: BASE_NOW_MS + 24 * 3_600_000,
						spreadCents: 18.01,
					}),
					makeCandidate({
						conditionId: "celsius",
						unit: "C",
					}),
					makeCandidate({
						conditionId: "bad-mode",
						temperatureMode: "monthly_avg",
					}),
				],
			}),
		);
		expect(res.ranked.map((r) => r.conditionId)).toEqual([
			"high-ok-13h",
			"low-ok-19h",
			"pre-day",
			"edge-max",
		]);
		expect(res.excludedByReason.outside_time_window).toBe(5);
		expect(res.excludedByReason.wide_spread).toBe(1);
		expect(res.excludedByReason.non_fahrenheit_unit).toBe(1);
		expect(res.excludedByReason.unsupported_temperature_mode).toBe(1);
	});

	it("enforces COMPLETE_SCAN, HELD_PRESERVATION, UNKNOWN_REFUSES, and input-order determinism", () => {
		const partial = rankExactIcaoWeatherMarkets(
			makeRequest({
				scanComplete: false,
				markets: [
					makeCandidate({ conditionId: "held-1", stationIcao: "KNYC" }),
					makeCandidate({ conditionId: "new-1", stationIcao: "KAUS" }),
				],
				held: [{ conditionId: "held-1" }],
			}),
		);
		expect(partial.scanComplete).toBe(false);
		expect(partial.admit).toEqual([]);
		expect(partial.paper).toEqual([]);
		expect(partial.live).toEqual(["held-1"]);
		expect(partial.keep).toEqual([{ conditionId: "held-1", rank: 1 }]);

		// HELD_PRESERVATION counts toward optional maxMarketsPerEvent.
		const capped = rankExactIcaoWeatherMarkets(
			makeRequest({
				markets: [
					makeCandidate({
						conditionId: "h1",
						eventId: "ev-a",
						closed: true,
						umaDisputed: true,
						spreadCents: 45,
						dayEndUtcMs: BASE_NOW_MS + 2 * 3_600_000,
					}),
					makeCandidate({ conditionId: "c1", eventId: "ev-a" }),
					makeCandidate({ conditionId: "c2", eventId: "ev-a" }),
				],
				held: [{ conditionId: "h1" }],
			}),
			{ ...WEATHER_PARITY_RANKER_CONFIG, maxMarketsPerEvent: 2 },
		);
		expect(capped.ranked.map((r) => r.conditionId)).toEqual(["h1", "c1"]);
		expect(capped.excludedByReason.max_markets_per_event).toBe(1);

		// UNKNOWN_REFUSES catches missing/invalid fields cleanly.
		const unknownRefused = rankExactIcaoWeatherMarkets(
			makeRequest({
				markets: [
					makeCandidate({ conditionId: "bad-closed", closed: null }),
					makeCandidate({ conditionId: "bad-accept", acceptingOrders: null }),
					makeCandidate({ conditionId: "bad-tick", tickSize: 0.03 }),
					makeCandidate({ conditionId: "same-tok", noTokenId: "yes-1" }),
					makeCandidate({
						conditionId: "inv-bounds",
						bracketMinInclusive: 80,
						bracketMaxInclusive: 70,
					}),
					makeCandidate({ conditionId: "ok" }),
				],
			}),
		);
		expect(unknownRefused.ranked.map((r) => r.conditionId)).toEqual(["ok"]);
		expect(unknownRefused.excludedByReason.missing_field).toBe(5);

		// Deterministic ordering: liquidityUsd DESC, hoursToDayEnd ASC, then conditionId ASC.
		const a = makeCandidate({
			conditionId: "cond-b",
			liquidityUsd: 500,
			dayEndUtcMs: BASE_NOW_MS + 24 * 3_600_000,
		});
		const b = makeCandidate({
			conditionId: "cond-a",
			liquidityUsd: 500,
			dayEndUtcMs: BASE_NOW_MS + 24 * 3_600_000,
		});
		const c = makeCandidate({
			conditionId: "cond-z",
			liquidityUsd: 500,
			dayEndUtcMs: BASE_NOW_MS + 20 * 3_600_000,
		});
		const d = makeCandidate({
			conditionId: "cond-liq",
			liquidityUsd: 1_500,
			dayEndUtcMs: BASE_NOW_MS + 36 * 3_600_000,
		});
		const e = makeCandidate({
			conditionId: "cond-null-liq",
			liquidityUsd: null,
			dayEndUtcMs: BASE_NOW_MS + 14 * 3_600_000,
		});
		const forward = rankExactIcaoWeatherMarkets(
			makeRequest({ markets: [a, b, c, d, e] }),
		);
		const reverse = rankExactIcaoWeatherMarkets(
			makeRequest({ markets: [e, d, c, b, a] }),
		);
		expect(forward).toEqual(reverse);
		expect(forward.ranked.map((r) => r.conditionId)).toEqual([
			"cond-liq",
			"cond-z",
			"cond-a",
			"cond-b",
			"cond-null-liq",
		]);
	});

	it("resolves append-only selector versions with Object.hasOwn", () => {
		const absent = resolveWeatherParityRankerVersion(undefined);
		expect(absent?.id).toBe(WEATHER_PARITY_RANKER_ABSENT_VERSION);
		expect(resolveWeatherParityRankerVersion("unknown")).toBeNull();
		expect(resolveWeatherParityRankerVersion("__proto__")).toBeNull();
		expect(resolveWeatherParityRankerVersion("toString")).toBeNull();
		if (absent) {
			const res = rankWeatherParityAtVersion(absent, makeRequest());
			expect(res.version).toBe("weather-parity-ranker/exact-icao");
			expect(res.ranked).toHaveLength(1);
		}
	});
});
