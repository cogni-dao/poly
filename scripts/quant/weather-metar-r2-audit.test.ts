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
	aggregateHistoricalOosShards,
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
	filterRoutineCadenceCausal,
	getStationUtcOffsetMin,
	type HistoricalOosShardReceipt,
	isLockboxDateExcluded,
	LOCKBOX_BOOT_IDS,
	type OosBracketSpec,
	type OosPricePt,
	type OosPriceSource,
	POST_993_996_WEATHER_BOOTS,
	parseBookTelemetry,
	parseClobMarketTelemetry,
	parseExtendedMetarResolution,
	parseIemMultiStationCsv,
	priceBandFor,
	renderMarkdownReport,
	shortArmLabel,
	simulateDailyHighEventWithProductionPlanner,
	simulateDailyLowDiagnostic,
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

	it("parses all 3 METAR resolution formats, DST offsets, and lockbox date exclusion", () => {
		const awc = parseExtendedMetarResolution(
			"https://aviationweather.gov/api/data/metar?ids=EGLC&format=json&hours=24&date=2026-11-16T03:00:00Z",
			"highest-temperature-in-london-on-november-15-2026",
			"2026-11-15T23:59:59Z",
		);
		assert.equal(awc?.icao, "EGLC");
		assert.equal(awc?.sourceKind, "awc");
		assert.equal(awc?.timezoneVerified, true);

		const wu = parseExtendedMetarResolution(
			"https://www.wunderground.com/history/daily/gb/london/EGLC/date/2026-06-15",
			"highest-temperature-in-london-on-june-15-2026",
			"2026-06-15T23:59:59Z",
		);
		assert.equal(wu?.icao, "EGLC");
		assert.equal(wu?.sourceKind, "wunderground");
		assert.equal(wu?.timezoneVerified, true);

		const wgov = parseExtendedMetarResolution(
			"https://www.weather.gov/wrh/timeseries?site=eglc",
			"highest-temperature-in-london-on-october-2-2026",
			"2026-10-02T23:59:59Z",
		);
		assert.equal(wgov?.icao, "EGLC");
		assert.equal(wgov?.sourceKind, "weather_gov");
		assert.equal(wgov?.timezoneVerified, true);
		assert.equal(
			wgov?.dayEndUtcMs !== undefined && wgov?.dayStartUtcMs !== undefined
				? (wgov.dayEndUtcMs - wgov.dayStartUtcMs) / 3_600_000
				: 0,
			24,
		);

		const unk = parseExtendedMetarResolution(
			"https://www.weather.gov/wrh/timeseries?site=zzzz",
			"highest-temperature-in-nowhere-on-october-2-2026",
			"2026-10-02T23:59:59Z",
		);
		assert.equal(unk?.timezoneVerified, false);

		// DST checks: KLGA EDT (-240) in July vs EST (-300) in December
		assert.equal(
			getStationUtcOffsetMin(Date.parse("2026-07-15T12:00:00Z"), "KLGA"),
			-240,
		);
		assert.equal(
			getStationUtcOffsetMin(Date.parse("2026-12-15T12:00:00Z"), "KLGA"),
			-300,
		);
		assert.equal(
			getStationUtcOffsetMin(Date.parse("2026-07-15T12:00:00Z"), "EGLC"),
			60,
		);
		assert.equal(
			getStationUtcOffsetMin(Date.parse("2026-12-15T12:00:00Z"), "EGLC"),
			0,
		);
		assert.equal(
			getStationUtcOffsetMin(Date.parse("2026-12-15T12:00:00Z"), "ZZZZ"),
			null,
		);

		// Lockbox calendar date 2026-12-23 exclusion
		assert.equal(
			isLockboxDateExcluded(
				Date.parse("2026-12-23T00:00:00Z"),
				Date.parse("2026-12-24T00:00:00Z"),
				"highest-temperature-in-london-on-december-23-2026",
				"2026-12-23T23:59:59Z",
			),
			true,
		);
		assert.equal(
			isLockboxDateExcluded(
				Date.parse("2026-12-22T00:00:00Z"),
				Date.parse("2026-12-23T00:00:00Z"),
				"highest-temperature-in-london-on-december-22-2026",
				"2026-12-22T23:59:59Z",
			),
			false,
		);
		assert.equal(
			isLockboxDateExcluded(
				Date.parse("2026-12-24T00:00:00Z"),
				Date.parse("2026-12-25T00:00:00Z"),
				"highest-temperature-in-london-on-december-24-2026",
				"2026-12-24T23:59:59Z",
			),
			false,
		);
	});

	it("detects routine cadence strictly causally using only prior 7 days", () => {
		const dayStart = Date.parse("2026-11-15T00:00:00Z");
		const dayEnd = Date.parse("2026-11-16T00:00:00Z");
		const prior = Array.from({ length: 12 }, (_, i) => ({
			obsMs: dayStart - (i + 1) * 3_600_000, // minute :00
			tenthsC: 100,
			isSpeci: false,
		}));
		const inDay = [
			{ obsMs: dayStart + 12 * 3_600_000, tenthsC: 150, isSpeci: false }, // :00 routine
			{
				obsMs: dayStart + 12 * 3_600_000 + 17 * 60_000,
				tenthsC: 190,
				isSpeci: false,
			}, // :17 off-cadence SPECI
		];
		const futurePerturb = Array.from({ length: 40 }, (_, i) => ({
			obsMs: dayEnd + i * 3_600_000 + 17 * 60_000, // minute :17 in future must NOT leak
			tenthsC: 100,
			isSpeci: false,
		}));
		const r1 = filterRoutineCadenceCausal(
			[...prior, ...inDay],
			dayStart,
			dayEnd,
		);
		const r2 = filterRoutineCadenceCausal(
			[...prior, ...inDay, ...futurePerturb],
			dayStart,
			dayEnd,
		);
		assert.deepEqual(r1, r2);
		assert.equal(r1[0]?.isSpeci, false);
		assert.equal(r1[1]?.isSpeci, true);
	});

	it("runs production planMetarLockOrders parity, rewarm_cancel, strict PIT, and live fd fees", () => {
		const dayStart = Date.parse("2026-11-15T00:00:00Z");
		const dayEnd = Date.parse("2026-11-16T00:00:00Z");
		const obs = [
			{ obsAtMs: dayStart + 13 * 3_600_000, tempC: 20, isSpeci: false },
			{ obsAtMs: dayStart + 14 * 3_600_000, tempC: 19, isSpeci: false },
			// Post-peak lock activates at 15:00Z (localHour=15, 2h since high, drop 2C)
			{ obsAtMs: dayStart + 15 * 3_600_000, tempC: 18, isSpeci: false },
			// Rewarm invalidates lock at 15:10Z (obs pub 15:13Z)
			{
				obsAtMs: dayStart + 15 * 3_600_000 + 10 * 60_000,
				tempC: 21,
				isSpeci: false,
			},
		];
		const winner: OosBracketSpec = {
			conditionId: `0x${"a".repeat(64)}`,
			label: "20C",
			minInclusive: 20,
			maxInclusive: 20,
			yesTokenId: "yes-20",
			noTokenId: "no-20",
			wonYes: 0,
		};
		const banned: OosBracketSpec = {
			conditionId: `0x${"b".repeat(64)}`,
			label: "21C",
			minInclusive: 21,
			maxInclusive: 21,
			yesTokenId: "yes-21",
			noTokenId: "no-21",
			wonYes: 1,
		};
		const pxMap = new Map<string, readonly OosPricePt[]>([
			[
				winner.conditionId,
				[
					{ tsMs: dayStart + 15 * 3_600_000 + 180_000, pYes: 0.9 }, // placed at 15:03Z, bid 0.90
					// Dip at 15:20Z occurs AFTER rewarm_cancel at 15:13Z -> MUST NOT fill
					{ tsMs: dayStart + 15 * 3_600_000 + 20 * 60_000, pYes: 0.8 },
				],
			],
			[
				banned.conditionId,
				[
					{ tsMs: dayStart + 15 * 3_600_000 + 180_000, pYes: 0.03 }, // NO = 0.97 (banned upper tail)
					{ tsMs: dayStart + 15 * 3_600_000 + 240_000, pYes: 0.02 }, // NO = 0.98 (stays banned)
					{ tsMs: dayStart + 15 * 3_600_000 + 600_000, pYes: 0.01 },
				],
			],
		]);
		const srcMap = new Map<string, OosPriceSource>([
			[winner.conditionId, "ph5m"],
			[banned.conditionId, "ph30m"],
		]);
		const rows = simulateDailyHighEventWithProductionPlanner({
			eventSlug: "highest-temperature-in-london-on-november-15-2026",
			icao: "EGLC",
			unit: "C",
			dayEndUtcMs: dayEnd,
			causalObs: obs,
			brackets: [winner, banned],
			pricesByCond: pxMap,
			priceSourceByCond: srcMap,
		});
		const prodWin = rows.find(
			(r) => r.arm === "ML_PROD_900s" && r.conditionId === winner.conditionId,
		);
		assert.ok(prodWin);
		assert.equal(prodWin.branch, "post_peak_winner_yes");
		assert.equal(prodWin.flags & 2, 0, "rewarm_cancel must prevent late fill");
		assert.equal(prodWin.flags & 8, 8, "FLAG_REWARM must be set");

		// Exact live fd fee on ML_DIAG_CROSS (bestAsk=0.90 -> 0.01 * 0.90 * 0.10 = 0.0009)
		const diag = rows.find(
			(r) => r.arm === "ML_DIAG_CROSS" && r.conditionId === winner.conditionId,
		);
		assert.ok(diag);
		assert.equal(diag.feePerSh, 0.0009);

		// Upper-tail >=0.96 banned in ML_PROD_900s, tracked in ML_96_100_NEG_CTRL
		const prodBanned = rows.find(
			(r) => r.arm === "ML_PROD_900s" && r.conditionId === banned.conditionId,
		);
		assert.equal(prodBanned, undefined);
		const negCtrl = rows.find(
			(r) =>
				r.arm === "ML_96_100_NEG_CTRL" && r.conditionId === banned.conditionId,
		);
		assert.ok(negCtrl);
		assert.equal(negCtrl.pFill, 0.97);
	});

	it("isolates daily_low post-trough diagnostic and aggregates shards with exact dedup, parity, and flags", () => {
		const dayStart = Date.parse("2026-11-15T00:00:00Z");
		const dayEnd = Date.parse("2026-11-16T00:00:00Z");
		const loObs = [
			{ obsAtMs: dayStart + 6 * 3_600_000, tempC: 5, isSpeci: false },
			{ obsAtMs: dayStart + 8 * 3_600_000, tempC: 6, isSpeci: false },
			{ obsAtMs: dayStart + 9 * 3_600_000, tempC: 7, isSpeci: false }, // localHour=9, >=1.5h since low, +2C
		];
		const b: OosBracketSpec = {
			conditionId: `0x${"c".repeat(64)}`,
			label: "5C",
			minInclusive: 5,
			maxInclusive: 5,
			yesTokenId: "yes-5",
			noTokenId: "no-5",
			wonYes: 1,
		};
		const dlRows = simulateDailyLowDiagnostic({
			eventSlug: "lowest-temperature-in-london-on-november-15-2026",
			icao: "EGLC",
			unit: "C",
			dayEndUtcMs: dayEnd,
			causalObs: loObs,
			brackets: [b],
			pricesByCond: new Map([
				[
					b.conditionId,
					[
						{ tsMs: dayStart + 9 * 3_600_000 + 180_000, pYes: 0.9 },
						{ tsMs: dayStart + 9 * 3_600_000 + 300_000, pYes: 0.88 },
						{ tsMs: dayStart + 9 * 3_600_000 + 900_000, pYes: 0.94 },
					],
				],
			]),
			priceSourceByCond: new Map([[b.conditionId, "ph5m"]]),
		});
		assert.ok(
			dlRows.some(
				(r) =>
					r.arm === "DL_POST_TROUGH_87_95" &&
					r.kind === "daily_low" &&
					r.branch === "low_winner_yes" &&
					(r.flags & 1) === 1,
			),
		);

		const shard1: HistoricalOosShardReceipt = {
			schemaVersion: 1,
			shardId: "s1",
			runId: "run-s1",
			startDate: "2026-11-01",
			endDate: "2026-11-15",
			lockboxDateExcluded: "2026-12-23",
			excludedLockboxDateEvents: 0,
			fetchedAtUtc: "2026-12-30T00:00:00Z",
			eventsScanned: 10,
			highEventsAnalyzed: 2,
			lowEventsAnalyzed: 1,
			skippedUnverifiedTz: 0,
			skippedNoIem: 0,
			skippedNoPrice: 0,
			tradesTruncatedCount: 0,
			iemStationsFetched: 2,
			iemStationsFailed: 0,
			events: [
				["ev-hi-1", "EGLC", "C", dayEnd, "2026-Q4", 0, 1, 0],
				// Unfilled event included in iemGammaParity
				["ev-hi-unfilled", "MMMX", "C", dayEnd, "2026-Q4", 0, 0, 0],
				["ev-lo-1", "EGLC", "C", dayEnd, "2026-Q4", 1, 1, 2],
			],
			rows: [
				[
					0,
					0,
					"0x1111111111",
					2,
					dayStart,
					1,
					0.9,
					0.94,
					0,
					1 | 2 | (1 << 6), // ph30m packed in bits 6..7
				],
				[2, 5, "0x2222222222", 5, dayStart, 1, 0.9, 0.93, 0, 1 | 2 | (2 << 6)], // trv2
			],
		};
		const shard2: HistoricalOosShardReceipt = {
			...shard1,
			shardId: "s2",
			runId: "run-s2",
			highEventsAnalyzed: 0,
			lowEventsAnalyzed: 0,
			excludedLockboxDateEvents: 1,
			events: [["ev-hi-1", "EGLC", "C", dayEnd, "2026-Q4", 0, 1, 0]],
			rows: [[0, 0, "0x1111111111", 2, dayStart, 1, 0.9, 0.94, 0, 1 | 2]], // duplicate
		};
		const agg = aggregateHistoricalOosShards([shard1, shard2]);
		assert.equal(agg.excludedLockboxDateEvents, 1);
		assert.equal(agg.iemGammaParity.dailyHighTotal, 2);
		assert.equal(agg.iemGammaParity.dailyHighMatched, 1);
		assert.equal(agg.iemGammaParity.mismatchStations.MMMX, 1);
		const prod = agg.arms.find(
			(a) => a.arm === "ML_PROD_900s" && a.execMode === "maker_strict",
		);
		assert.equal(prod?.nFills, 1);
		assert.ok(prod?.maxReconErr !== null && prod.maxReconErr < 1e-12);
		assert.equal(agg.prodByPriceSource.ph30m?.nFills, 1);
		assert.equal(agg.prodByQuarter["2026-Q4"]?.nFills, 1);
		assert.equal(agg.prodExMmmx.nFills, 1);

		// Regression: Dec-2026+ conditionIds sharing prefix 0x02... MUST NOT collide when trailing suffix differs.
		const decShard: HistoricalOosShardReceipt = {
			...shard1,
			shardId: "s-dec",
			events: [["ev-dec", "EGLC", "C", dayEnd, "2026-Q4", 0, 1, 0]],
			rows: [
				[0, 0, "0x022452b148-000100", 2, dayStart, 1, 0.9, 0.94, 0, 1 | 2],
				[0, 0, "0x022452b148-000200", 1, dayStart, 1, 0.91, 0.95, 0, 1 | 2],
			],
		};
		const decAgg = aggregateHistoricalOosShards([decShard]);
		assert.equal(
			decAgg.arms.find(
				(a) => a.arm === "ML_PROD_900s" && a.execMode === "maker_strict",
			)?.nFills,
			2,
		);
	});

	it("parses multi-station IEM ASOS CSV mapping US 3-letter and intl 4-letter ICAOs with SPECI detection", () => {
		const csv = [
			"station,valid,tmpc,metar",
			"# comment line",
			"LGA,2026-11-15 12:51,10.00,KLGA 151251Z 08007KT 10/05 A3000 RMK T01020050",
			"LGA,2026-11-15 13:10,11.00,SPECI KLGA 151310Z 08009KT 11/05 A2999",
			"EGLC,2026-11-15 13:20,9.00,EGLC 151320Z AUTO 09005KT 09/07 Q1010",
		].join("\n");
		const map = parseIemMultiStationCsv(
			csv,
			new Map([
				["LGA", "KLGA"],
				["EGLC", "EGLC"],
			]),
		);
		const lga = map.get("KLGA") ?? [];
		const eglc = map.get("EGLC") ?? [];
		assert.equal(lga.length, 2);
		assert.equal(lga[0]?.tenthsC, 102);
		assert.equal(lga[0]?.isSpeci, false);
		assert.equal(lga[1]?.isSpeci, true);
		assert.equal(eglc.length, 1);
		assert.equal(eglc[0]?.tenthsC, 90);
		assert.equal(eglc[0]?.isSpeci, false);
	});
});
