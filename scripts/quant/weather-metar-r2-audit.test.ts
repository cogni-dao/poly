// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `scripts/quant/weather-metar-r2-audit.test`
 * Purpose: Pure offline unit tests for `weather-metar-r2-audit.ts` covering
 *   lockbox exclusion, contract classification, live `fd`/`tick_size`/book
 *   parsing, exact 5-term markout conservation (full and Nautilus `midT=null`
 *   mode), Bonferroni `t`-stats, event clustering, `exTop3`, `daily_low` vs
 *   `daily_high` comparison, `bug.5373` invariant, and fixture execution.
 * Scope: Zero network I/O (`node:test`).
 * Links: https://poly.cognidao.org/work/items/spike.5047
 * @internal
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	aggregateHostedCatalogRuns,
	assertNonLockboxBoot,
	bonferroniTThreshold,
	buildFixtureReceipt,
	classifyWeatherContract,
	collectConditionIdArgs,
	computeDailyLowVsHighComparison,
	computeEventClusteredStats,
	computeFiveTermMarkout,
	computeLiveTakerFeeUsdc,
	E0_WEATHER_COUNTERPARTY_ECOLOGY,
	extractCityDayKey,
	extractDateKey,
	LOCKBOX_BOOT_IDS,
	POST_993_996_WEATHER_BOOTS,
	parseBookTelemetry,
	parseClobMarketTelemetry,
	priceBandFor,
	renderMarkdownReport,
	shortArmLabel,
} from "./weather-metar-r2-audit";

describe("weather-metar-r2-audit", () => {
	it("enforces sealed lockbox exclusion across guard and boot inventory", () => {
		assert.throws(
			() => assertNonLockboxBoot("cd7425ab858c"),
			/LOCKBOX_VIOLATION/,
		);
		assert.throws(
			() => assertNonLockboxBoot("preview/CD7425AB858C/"),
			/LOCKBOX_VIOLATION/,
		);
		assert.equal(POST_993_996_WEATHER_BOOTS.length, 11);
		for (const boot of POST_993_996_WEATHER_BOOTS) {
			assert.equal(LOCKBOX_BOOT_IDS.has(boot.bootId), false, boot.bootId);
			assert.equal(assertNonLockboxBoot(`preview/${boot.bootId}`), boot.bootId);
		}
	});

	it("classifies daily_high, daily_low, other_weather, and non_weather cleanly", () => {
		assert.equal(
			classifyWeatherContract({
				eventSlug: "highest-temperature-in-nyc-on-december-30-2026",
			}),
			"daily_high",
		);
		assert.equal(
			classifyWeatherContract({
				eventSlug: "lowest-temperature-in-sao-paulo-on-december-29-2026",
			}),
			"daily_low",
		);
		assert.equal(
			classifyWeatherContract({
				eventSlug:
					"highest-and-lowest-temperature-in-paris-on-december-30-2026",
			}),
			"other_weather",
		);
		assert.equal(
			classifyWeatherContract({
				eventSlug: "total-rainfall-in-seattle-december-2026",
			}),
			"other_weather",
		);
		assert.equal(
			classifyWeatherContract({ eventSlug: "nba-dal-gsw-2026-12-29" }),
			"non_weather",
		);
		assert.equal(
			extractCityDayKey("highest-temperature-in-nyc-on-december-30-2026"),
			"daily_high:nyc:december-30-2026",
		);
		assert.equal(
			extractCityDayKey("lowest-temperature-in-sao-paulo-on-december-29-2026"),
			"daily_low:sao-paulo:december-29-2026",
		);
		assert.equal(
			extractDateKey("lowest-temperature-in-sao-paulo-on-december-29-2026"),
			"december-29-2026",
		);
		assert.equal(priceBandFor(0.1), "<15c");
		assert.equal(priceBandFor(0.35), "15-50c");
		assert.equal(priceBandFor(0.7), "50-85c");
		assert.equal(priceBandFor(0.9), "85-96c");
		assert.equal(priceBandFor(0.98), "96-100c");
	});

	it("computes exact Polymarket live fd fees and parses clob-markets + dust-filtered books", () => {
		assert.equal(
			computeLiveTakerFeeUsdc(1, 0.5, { r: 0.01, e: 1, to: true }),
			0.0025,
		);
		assert.equal(
			computeLiveTakerFeeUsdc(1, 0.9, { r: 0.01, e: 1, to: true }),
			0.0009,
		);
		assert.equal(
			computeLiveTakerFeeUsdc(20, 0.5, { r: 0.01, e: 1, to: false }),
			0,
		);
		assert.equal(computeLiveTakerFeeUsdc(20, 0.5, null), 0);

		const m = parseClobMarketTelemetry(
			{
				condition_id: "0xABC",
				ts: "0.001",
				mos: "5",
				nr: true,
				ao: true,
				fd: { r: 0.01, e: 1, to: true },
				t: [
					{ t: "yes-1", o: "Yes" },
					{ t: "no-1", o: "No" },
				],
			},
			"0xfallback",
		);
		assert.equal(m.conditionId, "0xabc");
		assert.equal(m.tickSize, 0.001);
		assert.equal(m.fdKey, "r=0.01,e=1,to=true");
		assert.equal(m.feesEnabled, true);
		assert.equal(m.negRisk, true);
		assert.equal(m.yesTokenId, "yes-1");
		assert.equal(m.noTokenId, "no-1");

		const b = parseBookTelemetry({
			tick_size: "0.01",
			min_order_size: "5",
			bids: [
				{ price: "0.49", size: "10" }, // dust (<25sh)
				{ price: "0.47", size: "30" },
				{ price: "0.46", size: "50" },
			],
			asks: [
				{ price: "0.51", size: "5" }, // dust (<25sh)
				{ price: "0.52", size: "40" },
			],
		});
		assert.equal(b.tickSize, 0.01);
		assert.equal(b.bestBid25, 0.47);
		assert.equal(b.bestAsk25, 0.52);
		assert.equal(b.spreadCents25, 5);
		assert.ok(b.bidDepthUsdTop2c > 18);
	});

	it("conserves 5-term markout identically (<1e-12) in full and Nautilus midT=null modes", () => {
		const buyMaker = computeFiveTermMarkout({
			side: 1,
			shares: 20,
			fillPrice: 0.89,
			midT: 0.9,
			mid60: 0.91,
			mid300: 0.92,
			ySettle: 1,
			feeUsd: 0,
		});
		assert.ok(buyMaker.reconErr !== null && buyMaker.reconErr < 1e-12);
		assert.ok(Math.abs((buyMaker.t1HalfSpread ?? 0) - 0.01) < 1e-12);
		assert.ok(Math.abs((buyMaker.t3InstantToxicity ?? 0) - 0.01) < 1e-12);
		assert.ok(Math.abs((buyMaker.netPerShare ?? 0) - 0.11) < 1e-12);

		const sellMaker = computeFiveTermMarkout({
			side: -1,
			shares: 10,
			fillPrice: 0.3,
			midT: 0.28,
			mid60: 0.29,
			ySettle: 0,
			feeUsd: 0,
		});
		assert.ok(sellMaker.reconErr !== null && sellMaker.reconErr < 1e-12);
		assert.ok(Math.abs((sellMaker.netPerShare ?? 0) - 0.3) < 1e-12);

		const buyTaker = computeFiveTermMarkout({
			side: 1,
			shares: 10,
			fillPrice: 0.9,
			midT: 0.895,
			mid60: 0.91,
			ySettle: 1,
			feeUsd: computeLiveTakerFeeUsdc(10, 0.9, { r: 0.01, e: 1, to: true }),
		});
		assert.ok(buyTaker.reconErr !== null && buyTaker.reconErr < 1e-12);
		assert.ok(buyTaker.t5FeesSlip < 0);

		const nautilusMode = computeFiveTermMarkout({
			side: 1,
			shares: 5,
			fillPrice: 0.896,
			midT: null,
			mid60: 0.9935,
			ySettle: 1,
			feeUsd: 0,
		});
		assert.equal(nautilusMode.t1HalfSpread, null);
		assert.equal(nautilusMode.t3InstantToxicity, null);
		assert.ok(nautilusMode.t1PlusT3 !== null);
		assert.ok(nautilusMode.reconErr !== null && nautilusMode.reconErr < 1e-12);

		const unsettled = computeFiveTermMarkout({
			side: 1,
			shares: 5,
			fillPrice: 0.896,
			midT: null,
			mid60: 0.9935,
			ySettle: null,
			feeUsd: 0,
		});
		assert.equal(unsettled.t4MacroDrift, null);
		assert.equal(unsettled.netPerShare, null);
		assert.equal(unsettled.reconErr, null);
	});

	it("computes Bonferroni thresholds, event-clustered exTop3, H1/H2, and daily_low vs daily_high", () => {
		assert.ok(Math.abs(bonferroniTThreshold(1, 1.6) - 1.6449) < 0.001);
		assert.equal(bonferroniTThreshold(1, 2), 2);
		assert.ok(Math.abs(bonferroniTThreshold(8, 2) - 2.4977) < 0.002);
		assert.ok(Math.abs(bonferroniTThreshold(10, 2) - 2.5758) < 0.002);
		assert.ok(Math.abs(bonferroniTThreshold(20, 2) - 2.807) < 0.002);

		// Two brackets in one eventSlug must cluster into 1 event
		const stats = computeEventClusteredStats(
			[
				{ eventSlug: "ev-a", netUsd: 5, costUsd: 10, fills: 1, sortKeyMs: 1 },
				{ eventSlug: "ev-a", netUsd: 5, costUsd: 10, fills: 1, sortKeyMs: 2 },
				{ eventSlug: "ev-b", netUsd: 2, costUsd: 10, fills: 1, sortKeyMs: 3 },
				{ eventSlug: "ev-c", netUsd: 1, costUsd: 10, fills: 1, sortKeyMs: 4 },
				{ eventSlug: "ev-d", netUsd: -2, costUsd: 10, fills: 1, sortKeyMs: 5 },
			],
			{ nTrials: 8, zFloor: 2, rMinRoi: 0.02 },
		);
		assert.equal(stats.nEvents, 4);
		assert.equal(stats.totalNetUsd, 11);
		assert.equal(stats.exTop3NetUsd, -2); // drops ev-a(10), ev-b(2), ev-c(1)
		assert.equal(stats.h1NetUsd, 12);
		assert.equal(stats.h2NetUsd, -1);
		assert.equal(stats.passesTBonf, false); // nEvents=4 < 20
		assert.ok((stats.nStarEventsAtRMin ?? 0) > 0);

		const cmp = computeDailyLowVsHighComparison(
			[
				{ eventSlug: "hi-1", netUsd: 1, costUsd: 10, fills: 1 },
				{ eventSlug: "hi-2", netUsd: 2, costUsd: 10, fills: 1 },
			],
			[
				{ eventSlug: "lo-1", netUsd: 4, costUsd: 10, fills: 1 },
				{ eventSlug: "lo-2", netUsd: 3, costUsd: 10, fills: 1 },
			],
		);
		assert.equal(cmp.dailyHigh.roiPct, 15);
		assert.equal(cmp.dailyLow.roiPct, 35);
		assert.equal(cmp.roiDiffLowMinusHighPct, 20);
		assert.ok((cmp.welchTStatLowMinusHigh ?? 0) > 0);
		assert.equal(cmp.lowRoiSurvivesPositive, true);

		// Regression: multi-market events MUST be event-clustered before Welch SE (2.8284, not 4.8038)
		const clustered = computeDailyLowVsHighComparison(
			[
				{ eventSlug: "hi-1", netUsd: 1, costUsd: 10, fills: 1 },
				{ eventSlug: "hi-1", netUsd: 1.2, costUsd: 10, fills: 1 },
				{ eventSlug: "hi-2", netUsd: 2, costUsd: 10, fills: 1 },
				{ eventSlug: "hi-2", netUsd: 2.2, costUsd: 10, fills: 1 },
			],
			[
				{ eventSlug: "lo-1", netUsd: 4, costUsd: 10, fills: 1 },
				{ eventSlug: "lo-1", netUsd: 4.2, costUsd: 10, fills: 1 },
				{ eventSlug: "lo-2", netUsd: 3, costUsd: 10, fills: 1 },
				{ eventSlug: "lo-2", netUsd: 3.2, costUsd: 10, fills: 1 },
			],
		);
		assert.equal(clustered.welchTStatLowMinusHigh, 2.8284);
		assert.equal(
			shortArmLabel(
				"poly-maker-oscillator-cycle,minOpenPrice=0.05,maxOpenPrice=0.85,sellCycleMode=hybrid_unmatched",
			),
			"osc:hybrid_unmatched <85c",
		);
	});

	it("enforces bug.5373 daily_low=0, power gap detection, E0 ecology, and fixture report", () => {
		const fx = buildFixtureReceipt();
		assert.equal(fx.lockboxVerifiedUntouched, true);
		assert.equal(fx.verdict.scopedVerdict, "UNPROVEN");
		assert.equal(fx.verdict.liveCapitalGate, "BLOCK RELEASE");
		assert.equal(fx.tapeDepth.clears30dGate, false);
		assert.equal(fx.tapeDepth.clearsNEv20Gate, false);
		assert.equal(
			E0_WEATHER_COUNTERPARTY_ECOLOGY.metar_lock_beefslayer.complete,
			true,
		);
		assert.equal(
			E0_WEATHER_COUNTERPARTY_ECOLOGY.two_sided_bracket_mm_0xcd15.complete,
			true,
		);

		const ml = fx.arms.find((a) => a.algorithmId === "poly.metar-lock");
		assert.equal(ml?.bug5373DailyLowFillsZero, true);
		const mm = fx.arms.find(
			(a) => a.algorithmId === "poly.market-maker.two-sided",
		);
		assert.equal(mm?.dailyHigh.fills, 1);
		assert.equal(mm?.dailyLow.fills, 1);
		assert.equal(mm?.dailyHigh.mtmDiagnosticStats.nEvents, 1);
		assert.equal(mm?.dailyLow.mtmDiagnosticStats.roiPct, 16);

		const leaked = aggregateHostedCatalogRuns([
			{
				runId: "r-leak",
				status: "done",
				bootId: "ea332cbd3760",
				manifest: { algorithmId: "poly.metar-lock" },
				summary: {
					catalogArms: [
						{
							spec: "DEFAULT",
							fillsCount: 1,
							markets: [
								{
									conditionId: `0x${"9".repeat(64)}`,
									eventSlug: "lowest-temperature-in-nyc-on-december-30-2026",
									settled: true,
									fills: 1,
									costUsdc: 10,
									netUsdc: -10,
								},
							],
							fills: [],
						},
					],
				},
			},
		]);
		assert.equal(leaked.arms[0]?.bug5373DailyLowFillsZero, false);
		assert.match(leaked.verdict.summary, /FAIL bug\.5373/);
		assert.match(renderMarkdownReport(fx), /BLOCK RELEASE/);
		assert.deepEqual(
			collectConditionIdArgs([
				"--mode",
				"live-meta",
				"--cids=0xAAA,0xbbb",
				"--condition-ids",
				"0xCCC,0xddd",
			]),
			["0xaaa", "0xbbb", "0xccc", "0xddd"],
		);
	});
});
