// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { VERIFIED_ICAO_TIMEZONES } from "@/adapters/server/market-data/metar-weather-parser";
import { hashCanonical } from "@/features/algorithms/contract";
import { MARKET_MAKER_PLANNER_DIGEST } from "@/features/algorithms/market-maker/runtime/planner-digest";
import { REWARDS_MAKER_PLANNER_DIGEST } from "@/features/algorithms/rewards-maker/runtime/planner-digest";
import {
	DEFAULT_METAR_WEATHER_ALLOWED_ICAOS,
	DEFAULT_METAR_WEATHER_BLOCKED_ICAOS,
	METAR_WEATHER_RANKER_ABSENT_VERSION,
	METAR_WEATHER_RANKER_CONFIG,
	METAR_WEATHER_RANKER_SELECTOR_ID,
	METAR_WEATHER_RANKER_VERSION,
	type MetarWeatherCandidateInput,
	type MetarWeatherRankRequest,
	rankMetarWeatherAtVersion,
	rankMetarWeatherMarkets,
	resolveMetarWeatherRankerVersion,
} from "@/features/algorithms/selectors";

const BASE_NOW_MS = Date.UTC(2026, 11, 24, 15, 0, 0);

function makeCandidate(
	overrides: Partial<MetarWeatherCandidateInput> = {},
): MetarWeatherCandidateInput {
	return {
		conditionId: "cond-1",
		eventId: "ev-milan-1",
		eventSlug: "highest-temperature-in-milan-on-december-24-2026",
		stationIcao: "LIMC",
		bracketLabel: "7°C",
		unit: "C",
		bracketMinInclusive: 7,
		bracketMaxInclusive: 7,
		yesTokenId: "yes-1",
		noTokenId: "no-1",
		tickSize: 0.01,
		minOrderShares: 5,
		closed: false,
		acceptingOrders: true,
		umaDisputed: false,
		pendingReview: false,
		dayEndUtcMs: BASE_NOW_MS + 6 * 3_600_000,
		liquidityUsd: 1_500,
		spreadCents: 3,
		...overrides,
	};
}

function makeRequest(
	overrides: Partial<MetarWeatherRankRequest> = {},
): MetarWeatherRankRequest {
	return {
		markets: [makeCandidate()],
		held: [],
		nowMs: BASE_NOW_MS,
		scanComplete: true,
		liveSlots: 2,
		paperSlots: 2,
		...overrides,
	};
}

describe("metar-weather-ranker/v1", () => {
	it("matches VERIFIED_ICAO_TIMEZONES exactly and gates MMMX by default", () => {
		expect(METAR_WEATHER_RANKER_SELECTOR_ID).toBe("metar-weather-ranker");
		expect([...DEFAULT_METAR_WEATHER_ALLOWED_ICAOS]).toEqual(
			Object.keys(VERIFIED_ICAO_TIMEZONES).sort(),
		);
		expect(DEFAULT_METAR_WEATHER_ALLOWED_ICAOS).toHaveLength(61);
		expect(DEFAULT_METAR_WEATHER_BLOCKED_ICAOS).toEqual(["MMMX"]);
	});

	it("enforces COMPLETE_SCAN by emitting zero admissions on partial scans while preserving held markets", () => {
		const res = rankMetarWeatherMarkets(
			makeRequest({
				scanComplete: false,
				markets: [
					makeCandidate({ conditionId: "cond-held" }),
					makeCandidate({ conditionId: "cond-new", eventId: "ev-2" }),
				],
				held: [{ conditionId: "cond-held" }],
			}),
		);
		expect(res.scanComplete).toBe(false);
		expect(res.admit).toEqual([]);
		expect(res.paper).toEqual([]);
		expect(res.live).toEqual(["cond-held"]);
		expect(res.keep).toEqual([{ conditionId: "cond-held", rank: 1 }]);
	});

	it("enforces HELD_PRESERVATION even when held markets fail admission gates and counts them toward maxMarketsPerEvent", () => {
		const res = rankMetarWeatherMarkets(
			makeRequest({
				markets: [
					makeCandidate({
						conditionId: "cond-held-disputed",
						eventId: "ev-1",
						closed: true,
						umaDisputed: true,
						stationIcao: "MMMX",
					}),
					makeCandidate({
						conditionId: "cond-ev1-a",
						eventId: "ev-1",
						dayEndUtcMs: BASE_NOW_MS + 1 * 3_600_000,
					}),
					makeCandidate({
						conditionId: "cond-ev1-b",
						eventId: "ev-1",
						dayEndUtcMs: BASE_NOW_MS + 2 * 3_600_000,
					}),
					makeCandidate({
						conditionId: "cond-ev1-c",
						eventId: "ev-1",
						dayEndUtcMs: BASE_NOW_MS + 3 * 3_600_000,
					}),
				],
				held: [{ conditionId: "cond-held-disputed" }],
				liveSlots: 3,
			}),
		);
		expect(res.keep.map((k) => k.conditionId)).toEqual(["cond-held-disputed"]);
		expect(res.ranked.map((r) => r.conditionId)).toContain(
			"cond-held-disputed",
		);
		expect(res.ranked.filter((r) => r.eventId === "ev-1")).toHaveLength(3);
		expect(res.excludedByReason.max_markets_per_event).toBe(1);
		expect(res.live).toContain("cond-held-disputed");
	});

	it("accounts for every admission exclusion reason deterministically", () => {
		const res = rankMetarWeatherMarkets(
			makeRequest({
				markets: [
					makeCandidate({ conditionId: "c-valid", eventId: "ev-1" }),
					makeCandidate({
						conditionId: "c-missing",
						eventId: "ev-2",
						yesTokenId: "same",
						noTokenId: "same",
					}),
					makeCandidate({
						conditionId: "c-closed",
						eventId: "ev-3",
						closed: true,
					}),
					makeCandidate({
						conditionId: "c-no-accept",
						eventId: "ev-4",
						acceptingOrders: false,
					}),
					makeCandidate({
						conditionId: "c-disputed",
						eventId: "ev-5",
						umaDisputed: true,
					}),
					makeCandidate({
						conditionId: "c-unknown-icao",
						eventId: "ev-6",
						stationIcao: "XXXX",
					}),
					makeCandidate({
						conditionId: "c-mmmx",
						eventId: "ev-7",
						stationIcao: "MMMX",
					}),
					makeCandidate({
						conditionId: "c-ended",
						eventId: "ev-8",
						dayEndUtcMs: BASE_NOW_MS - 1,
					}),
					makeCandidate({
						conditionId: "c-too-far",
						eventId: "ev-9",
						dayEndUtcMs: BASE_NOW_MS + 25 * 3_600_000,
					}),
					makeCandidate({ conditionId: "c-ev1-2", eventId: "ev-1" }),
					makeCandidate({ conditionId: "c-ev1-3", eventId: "ev-1" }),
					makeCandidate({ conditionId: "c-ev1-4", eventId: "ev-1" }),
				],
			}),
		);
		expect(res.excludedByReason).toEqual({
			missing_field: 1,
			closed: 1,
			not_accepting_orders: 1,
			uma_disputed: 1,
			unverified_icao: 1,
			gated_icao: 1,
			outside_time_window: 2,
			max_markets_per_event: 1,
		});
		expect(res.ranked.map((r) => r.conditionId)).toHaveLength(3);
	});

	it("is byte-identical across input permutations and deduplicates duplicate conditionIds", () => {
		const c1 = makeCandidate({
			conditionId: "c-1",
			eventId: "ev-1",
			dayEndUtcMs: BASE_NOW_MS + 2 * 3_600_000,
			liquidityUsd: 4_000,
		});
		const c2 = makeCandidate({
			conditionId: "c-2",
			eventId: "ev-2",
			dayEndUtcMs: BASE_NOW_MS + 8 * 3_600_000,
			liquidityUsd: 500,
		});
		const c3 = makeCandidate({
			conditionId: "c-3",
			eventId: "ev-3",
			dayEndUtcMs: BASE_NOW_MS + 2 * 3_600_000,
			liquidityUsd: 4_000,
		});
		const r1 = rankMetarWeatherMarkets(makeRequest({ markets: [c1, c2, c3] }));
		const r2 = rankMetarWeatherMarkets(
			makeRequest({ markets: [c3, c1, c2, c1] }),
		);
		expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
		expect(r1.ranked.map((r) => r.conditionId)).toEqual(["c-1", "c-3", "c-2"]);
		expect(r1.live).toEqual(["c-1", "c-3"]);
		expect(r1.paper).toEqual(["c-2"]);

		// Nit #5: duplicate conditionId tie-break is invariant to object key insertion order.
		const dupA = makeCandidate({
			conditionId: "c-dup",
			eventId: "ev-d",
			liquidityUsd: 1_000,
		});
		const dupB = makeCandidate({
			conditionId: "c-dup",
			eventId: "ev-d",
			liquidityUsd: 2_000,
		});
		const dupBPermuted: typeof dupB = {
			spreadCents: dupB.spreadCents,
			liquidityUsd: dupB.liquidityUsd,
			dayEndUtcMs: dupB.dayEndUtcMs,
			acceptingOrders: dupB.acceptingOrders,
			closed: dupB.closed,
			minOrderShares: dupB.minOrderShares,
			tickSize: dupB.tickSize,
			noTokenId: dupB.noTokenId,
			yesTokenId: dupB.yesTokenId,
			bracketMaxInclusive: dupB.bracketMaxInclusive,
			bracketMinInclusive: dupB.bracketMinInclusive,
			unit: dupB.unit,
			bracketLabel: dupB.bracketLabel,
			stationIcao: dupB.stationIcao,
			eventSlug: dupB.eventSlug,
			eventId: dupB.eventId,
			conditionId: dupB.conditionId,
		};
		const d1 = rankMetarWeatherMarkets(makeRequest({ markets: [dupA, dupB] }));
		const d2 = rankMetarWeatherMarkets(
			makeRequest({ markets: [dupBPermuted, dupA] }),
		);
		expect(JSON.stringify(d1)).toBe(JSON.stringify(d2));
	});

	it("resolves version safely via Object.hasOwn and preserves existing family digests (ABSENT_IS_OLD)", () => {
		expect(resolveMetarWeatherRankerVersion(undefined)?.id).toBe(
			METAR_WEATHER_RANKER_ABSENT_VERSION,
		);
		expect(METAR_WEATHER_RANKER_ABSENT_VERSION).toBe(
			METAR_WEATHER_RANKER_VERSION,
		);
		expect(
			resolveMetarWeatherRankerVersion("metar-weather-ranker/v99"),
		).toBeNull();
		expect(resolveMetarWeatherRankerVersion("__proto__")).toBeNull();
		expect(resolveMetarWeatherRankerVersion("toString")).toBeNull();

		const version = resolveMetarWeatherRankerVersion(
			METAR_WEATHER_RANKER_VERSION,
		);
		expect(version).not.toBeNull();
		if (version === null) {
			throw new Error("Expected metar-weather-ranker/v1 version");
		}
		const atVersion = rankMetarWeatherAtVersion(version, makeRequest());
		expect(atVersion.version).toBe("metar-weather-ranker/v1");
		expect(hashCanonical(METAR_WEATHER_RANKER_CONFIG)).toMatch(
			/^sha256:[a-f0-9]{64}$/,
		);
		expect(MARKET_MAKER_PLANNER_DIGEST).toBe(
			"fffc2272a650cf86236268a423902737dba1333d",
		);
		expect(REWARDS_MAKER_PLANNER_DIGEST).toBe(
			"sha256:b8550b05cf4a77b5d7efbd7d9bc2d4cdf601c86422e23c6171a9b085ff03dca1",
		);
	});
});
