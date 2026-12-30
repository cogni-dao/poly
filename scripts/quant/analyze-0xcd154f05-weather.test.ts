// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/analyze-0xcd154f05-weather.test.ts
 * Purpose: Pure offline unit tests for `analyze-0xcd154f05-weather.ts` covering
 *   contract classification, bracket parsing, DST-aware timezone handling, IEM CSV &
 *   routine cadence filtering, strictly causal METAR timing/elimination flags, FIFO
 *   holding-duration & PnL conservation, and edge-archetype classification.
 * Scope: Zero external network I/O (`node:test`).
 * Links: https://poly.cognidao.org/knowledge/trader-beefslayer,
 *   https://poly.cognidao.org/knowledge/quant-proof-checklist
 * @internal
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	classifyEdgeArchetype,
	classifyTempContract,
	computeFifoHoldingAndExitStats,
	computeStationDayMetarStats,
	evaluateCausalMetarAtFill,
	filterStationRoutineObs,
	getLocalHour,
	parseBracketBounds,
	parseIemCsv,
	parseMetarResolutionSource,
	roundTenthsToWhole,
	toPriceBand,
} from "./analyze-0xcd154f05-weather";

describe("analyze-0xcd154f05-weather", () => {
	it("classifies daily_high, daily_low, contradictory, and non-weather contracts", () => {
		assert.equal(
			classifyTempContract("Highest temperature in Lucknow on August 28?"),
			"daily_high",
		);
		assert.equal(
			classifyTempContract("lowest-temperature-in-helsinki-on-december-12"),
			"daily_low",
		);
		assert.equal(
			classifyTempContract("Daily highest and lowest temperature in NYC?"),
			"other_weather",
		);
		assert.equal(
			classifyTempContract("Will BTC reach 100k before Jan 1?"),
			"non_weather",
		);
	});

	it("parses below, range, exact, and above brackets including negatives", () => {
		assert.deepEqual(parseBracketBounds("5°C or below"), {
			unit: "C",
			kind: "below",
			minInclusive: null,
			maxInclusive: 5,
			center: 5,
		});
		assert.deepEqual(parseBracketBounds("between -4 and -2°C"), {
			unit: "C",
			kind: "range",
			minInclusive: -4,
			maxInclusive: -2,
			center: -3,
		});
		assert.deepEqual(parseBracketBounds("68-69°F"), {
			unit: "F",
			kind: "range",
			minInclusive: 68,
			maxInclusive: 69,
			center: 68.5,
		});
		assert.deepEqual(parseBracketBounds("32°C"), {
			unit: "C",
			kind: "exact",
			minInclusive: 32,
			maxInclusive: 32,
			center: 32,
		});
		assert.deepEqual(parseBracketBounds("18°C or higher"), {
			unit: "C",
			kind: "above",
			minInclusive: 18,
			maxInclusive: null,
			center: 18,
		});
		assert.equal(parseBracketBounds("not a bracket"), null);
	});

	it("parses aviationweather resolutionSource with DST-aware window and fails closed on unknown ICAO", () => {
		const win = parseMetarResolutionSource(
			"https://aviationweather.gov/api/data/metar?ids=EFHK&date=2026-08-21T00:00:00Z",
		);
		assert.ok(win);
		assert.equal(win.icao, "EFHK");
		assert.equal(win.timezoneVerified, true);
		assert.equal(win.dayEndUtcMs, Date.parse("2026-08-20T21:00:00Z"));
		assert.equal(win.dayStartUtcMs, Date.parse("2026-08-19T21:00:00Z"));
		assert.equal(
			getLocalHour(Date.parse("2026-08-20T12:30:00Z"), "EFHK"),
			15.5,
		);

		// US DST winter vs summer check
		assert.equal(getLocalHour(Date.parse("2026-07-15T18:00:00Z"), "KLGA"), 14);
		assert.equal(getLocalHour(Date.parse("2026-01-15T18:00:00Z"), "KLGA"), 13);

		// Unknown ICAO fails closed to null localHour
		assert.equal(
			getLocalHour(Date.parse("2026-08-20T12:00:00Z"), "ZZZZ"),
			null,
		);
		const unkWin = parseMetarResolutionSource(
			"https://aviationweather.gov/api/data/metar?ids=ZZZZ&date=2026-08-21T03:00:00Z",
		);
		assert.ok(unkWin);
		assert.equal(unkWin.timezoneVerified, false);
	});

	it("parses legacy wunderground resolutionSource URLs with DST-aware midnight bounds and fails closed on unknown ICAO", () => {
		const wu = parseMetarResolutionSource(
			"https://www.wunderground.com/history/daily/gb/london/EGLC",
			"lowest-temperature-in-london-on-august-20-2026",
			"2026-08-20T12:00:00Z",
		);
		assert.ok(wu);
		assert.equal(wu.icao, "EGLC");
		assert.equal(wu.timezoneVerified, true);
		// Europe/London BST (UTC+1) in August: 2026-08-20 00:00 BST == 2026-08-19T23:00Z
		assert.equal(wu.dayStartUtcMs, Date.parse("2026-08-19T23:00:00Z"));
		assert.equal(wu.dayEndUtcMs, Date.parse("2026-08-20T23:00:00Z"));

		const wuDate = parseMetarResolutionSource(
			"https://www.wunderground.com/history/daily/kr/incheon/RKSI/date/2026-07-05",
		);
		assert.ok(wuDate);
		assert.equal(wuDate.icao, "RKSI");
		assert.equal(wuDate.timezoneVerified, true);
		assert.equal(wuDate.dayStartUtcMs, Date.parse("2026-07-04T15:00:00Z"));
		assert.equal(wuDate.dayEndUtcMs, Date.parse("2026-07-05T15:00:00Z"));

		const wuUnk = parseMetarResolutionSource(
			"https://www.wunderground.com/history/daily/xx/nowhere/ZZZZ",
			"highest-temperature-in-nowhere-on-august-20-2026",
		);
		assert.ok(wuUnk);
		assert.equal(wuUnk.icao, "ZZZZ");
		assert.equal(wuUnk.timezoneVerified, false);
	});

	it("filters SPECI and off-cadence observations and extracts daily peak/trough", () => {
		const lines = ["station,valid,tmpc,metar"];
		// 12 routine :00 obs on 2026-08-20 UTC, peaking at 14:00 (25.0C) and troughing at 04:00 (12.0C)
		// Use small realistic ±1-2°C step changes around midpoints (avoiding >5°C single-point glitch filter)
		const temps = [15, 14, 12, 14, 17, 20, 22, 25, 23, 21, 19, 17];
		for (let h = 0; h < 12; h += 1) {
			const hour = String(h * 2).padStart(2, "0");
			const temp = temps[h] as number;
			const tGroup = `T0${String(temp * 10).padStart(3, "0")}0100`;
			lines.push(
				`EFHK,2026-08-20 ${hour}:00,${temp},EFHK 20${hour}00Z 10005KT ${String(temp).padStart(2, "0")}/10 Q1015 RMK ${tGroup}`,
			);
		}
		// Off-cadence SPECI spike to 28.0C at 15:17 UTC — must be excluded!
		lines.push(
			"EFHK,2026-08-20 15:17,28,SPECI EFHK 201517Z 10005KT 28/10 Q1015",
		);
		// Off-cadence untagged :17 spike to 29.0C — must be excluded by fixed-cadence filter!
		lines.push("EFHK,2026-08-20 16:17,29,EFHK 201617Z 10005KT 29/10 Q1015");
		const parsed = parseIemCsv(lines.join("\n"));
		const routine = filterStationRoutineObs(parsed);
		assert.equal(routine.length, 12);
		const stats = computeStationDayMetarStats(
			routine,
			Date.parse("2026-08-20T00:00:00Z"),
			Date.parse("2026-08-21T00:00:00Z"),
			"EGLL",
		);
		assert.ok(stats);
		assert.equal(stats.observedHighTenthsC, 250);
		assert.equal(stats.peakObsMs, Date.parse("2026-08-20T14:00:00Z"));
		assert.equal(stats.observedLowTenthsC, 120);
		assert.equal(stats.troughObsMs, Date.parse("2026-08-20T04:00:00Z"));
		assert.equal(roundTenthsToWhole(250, "C"), 25);
		assert.equal(roundTenthsToWhole(250, "F"), 77);
	});

	it("evaluates strict PIT METAR timing and causal elimination for daily_high and daily_low", () => {
		const dayStart = Date.parse("2026-08-20T00:00:00Z");
		const dayEnd = Date.parse("2026-08-21T00:00:00Z");
		const obs = [
			{
				obsMs: Date.parse("2026-08-20T04:00:00Z"),
				tenthsC: 100,
				isSpeci: false,
			},
			{
				obsMs: Date.parse("2026-08-20T14:00:00Z"),
				tenthsC: 250,
				isSpeci: false,
			},
			{
				obsMs: Date.parse("2026-08-20T16:00:00Z"),
				tenthsC: 230,
				isSpeci: false,
			},
		];
		const stats = computeStationDayMetarStats(obs, dayStart, dayEnd, "EGLL");
		assert.ok(stats);

		// D-1 fill
		const d1 = evaluateCausalMetarAtFill({
			stats,
			fillTsMs: Date.parse("2026-08-19T12:00:00Z"),
			dayStartUtcMs: dayStart,
			dayEndUtcMs: dayEnd,
			pubLagMs: 5 * 60_000,
			contractKind: "daily_high",
			bracket: parseBracketBounds("24°C"),
			icao: "EGLL",
		});
		assert.equal(d1.timingBucket, "D-1");
		assert.equal(d1.eliminatedByMetar, false);

		// Just 2m after peak with 5m pubLagMs => STILL pre-extremum (strict PIT!)
		const pitPre = evaluateCausalMetarAtFill({
			stats,
			fillTsMs: Date.parse("2026-08-20T14:02:00Z"),
			dayStartUtcMs: dayStart,
			dayEndUtcMs: dayEnd,
			pubLagMs: 5 * 60_000,
			contractKind: "daily_high",
			bracket: parseBracketBounds("24°C"),
			icao: "EGLL",
		});
		assert.equal(pitPre.timingBucket, "D0_pre_extremum");
		assert.equal(pitPre.eliminatedByMetar, false);

		// 16:10 UTC (after 14:00 peak + 5m lag and 16:00 drop to 23C): eliminated + drop-locked!
		const postLock = evaluateCausalMetarAtFill({
			stats,
			fillTsMs: Date.parse("2026-08-20T16:10:00Z"),
			dayStartUtcMs: dayStart,
			dayEndUtcMs: dayEnd,
			pubLagMs: 5 * 60_000,
			contractKind: "daily_high",
			bracket: parseBracketBounds("24°C"),
			icao: "EGLL",
		});
		assert.equal(postLock.timingBucket, "D0_post_extremum_ge90m");
		assert.equal(postLock.eliminatedByMetar, true);
		assert.equal(postLock.postExtremumDropLock, true);

		// Daily low: 10C observed at 04:00 eliminates >=12C bracket after 04:05 UTC
		const lowElim = evaluateCausalMetarAtFill({
			stats,
			fillTsMs: Date.parse("2026-08-20T05:00:00Z"),
			dayStartUtcMs: dayStart,
			dayEndUtcMs: dayEnd,
			pubLagMs: 5 * 60_000,
			contractKind: "daily_low",
			bracket: parseBracketBounds("12°C or higher"),
			icao: "EGLL",
		});
		assert.equal(lowElim.timingBucket, "D0_post_extremum_lt90m");
		assert.equal(lowElim.eliminatedByMetar, true);
	});

	it("conserves FIFO round-trip vs settlement PnL exactly", () => {
		const settle = new Map<string, number>([["tokYes", 1]]);
		const t0 = Date.parse("2026-08-20T10:00:00Z");
		const res = computeFifoHoldingAndExitStats(
			[
				{
					conditionId: "c1",
					tokenId: "tokYes",
					side: "BUY",
					size: 100,
					price: 0.4,
					tsMs: t0,
					isMaker: true,
				},
				{
					conditionId: "c1",
					tokenId: "tokYes",
					side: "SELL",
					size: 40,
					price: 0.65,
					tsMs: t0 + 2 * 3_600_000,
					isMaker: true,
				},
			],
			settle,
			t0 + 14 * 3_600_000,
			t0 + 18 * 3_600_000,
		);
		assert.equal(res.totalBoughtShares, 100);
		assert.equal(res.totalSoldShares, 40);
		assert.equal(res.sellShareRatio, 0.4);
		assert.equal(res.roundTripTradingPnl, 10); // 40 * (0.65 - 0.40) = $10
		assert.equal(res.holdToSettlementPnl, 36); // 60 * (1.00 - 0.40) = $36
		assert.equal(res.roundTripHoldHours[0], 2);
		assert.equal(res.settleHoldToDayEndHours[0], 14);
		assert.equal(toPriceBand(0.95), "85-96c");
		assert.equal(toPriceBand(0.96), "96-100c");
	});

	it("classifies all 4 edge archetypes and keeps transferability UNPROVEN", () => {
		const post = classifyEdgeArchetype({
			prePeakPnlUsd: 20,
			postPeakPnlUsd: 80,
			prePeakNotionalUsd: 200,
			postPeakNotionalUsd: 800,
			roundTripTradingPnlUsd: 5,
			holdToSettlementPnlUsd: 95,
			sellShareRatio: 0.05,
			highPricePostPeakSharePct: 75,
		});
		assert.equal(post.archetype, "POST_PEAK_METAR_CONFIRMATION");
		assert.equal(post.transferabilityVerdict, "UNPROVEN");

		const pre = classifyEdgeArchetype({
			prePeakPnlUsd: 85,
			postPeakPnlUsd: 15,
			prePeakNotionalUsd: 900,
			postPeakNotionalUsd: 100,
			roundTripTradingPnlUsd: 0,
			holdToSettlementPnlUsd: 100,
			sellShareRatio: 0,
			highPricePostPeakSharePct: 10,
		});
		assert.equal(pre.archetype, "PRE_PEAK_SYNOPTIC_NWP");

		const mm = classifyEdgeArchetype({
			prePeakPnlUsd: 50,
			postPeakPnlUsd: 50,
			prePeakNotionalUsd: 500,
			postPeakNotionalUsd: 500,
			roundTripTradingPnlUsd: 70,
			holdToSettlementPnlUsd: 30,
			sellShareRatio: 0.65,
			highPricePostPeakSharePct: 50,
		});
		assert.equal(mm.archetype, "TWO_SIDED_BRACKET_SPREAD_MM");

		const hybrid = classifyEdgeArchetype({
			prePeakPnlUsd: 50,
			postPeakPnlUsd: 50,
			prePeakNotionalUsd: 500,
			postPeakNotionalUsd: 500,
			roundTripTradingPnlUsd: 10,
			holdToSettlementPnlUsd: 90,
			sellShareRatio: 0.1,
			highPricePostPeakSharePct: 55,
		});
		assert.equal(hybrid.archetype, "HYBRID_NWP_PLUS_POST_PEAK");
	});
});
