// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: scripts/quant/regime-classifier-audit.test.ts
 * Purpose: Pure offline unit tests for `regime-classifier-audit.ts` covering
 *   lockbox exclusion, 5-term markout conservation, live `fd`/tick rounding,
 *   complement orientation and echo deduplication, prefix invariance,
 *   stratified chronological DEV/VAL splits, pessimistic fills, Bonferroni/DSR
 *   stats, catalog comparison, and deterministic fixture mode.
 * Scope: Zero network I/O (`node:test`).
 * Links: https://poly.cognidao.org/work/items/spike.5041
 * @internal
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	analyzeCatalogBacktestComparison,
	assertNonLockboxBoot,
	assignStratifiedChronologicalSplits,
	bonferroniThreshold,
	buildCausalBars,
	buildFixtureMarkets,
	canonicalEventSlug,
	classifyVertical,
	computeFiveTermMarkout,
	computeTakerFee,
	dedupeAndOrientPrints,
	deflatedSharpeRatio,
	effectiveTickSize,
	evaluateCohort,
	eventClusteredStats,
	extractCausalPitFeatures,
	LOCKBOX_BOOT_IDS,
	MAX_RESULT_BYTES,
	NON_LOCKBOX_R2_ANCHOR_EVENTS,
	pairedEventDiffStats,
	simulateSingleArm,
	snapToTick,
	verifyPrefixInvariance,
	winnerYesFromOutcomePrices,
} from "./regime-classifier-audit";

describe("regime-classifier-audit", () => {
	it("enforces sealed lockbox exclusion across guard and embedded anchors", () => {
		assert.throws(
			() => assertNonLockboxBoot("cd7425ab858c"),
			/LOCKBOX_VIOLATION/,
		);
		assert.throws(
			() => assertNonLockboxBoot("preview/CD7425AB858C/"),
			/LOCKBOX_VIOLATION/,
		);
		assert.doesNotThrow(() => assertNonLockboxBoot("preview/719b0c7712ee"));
		assert.doesNotThrow(() => assertNonLockboxBoot("2eff17b03dec"));
		assert.ok(NON_LOCKBOX_R2_ANCHOR_EVENTS.length >= 130);
		for (const ref of NON_LOCKBOX_R2_ANCHOR_EVENTS) {
			assert.equal(LOCKBOX_BOOT_IDS.has(ref.bootId), false, ref.slug);
			assert.doesNotThrow(() => assertNonLockboxBoot(ref.bootId));
		}
	});

	it("canonicalizes -more-markets slugs and classifies all 4 verticals", () => {
		assert.equal(
			canonicalEventSlug("POR-GIL-ARO-2026-12-28-more-markets"),
			"por-gil-aro-2026-12-28",
		);
		assert.equal(
			classifyVertical("highest-temperature-in-nyc-on-december-28-2026", true),
			"weather",
		);
		assert.equal(
			classifyVertical("bitcoin-above-on-december-29-2026", false),
			"crypto",
		);
		assert.equal(classifyVertical("nba-dal-gsw-2026-12-22", false), "sports");
		assert.equal(classifyVertical("world-cup-winner-2026", true), "negrisk");
	});

	it("conserves 5-term markout decomposition identically for BUY/SELL maker/taker", () => {
		const buyMaker = computeFiveTermMarkout({
			side: 1,
			shares: 5,
			fillPx: 0.48,
			midT: 0.5,
			mid60: 0.47,
			mid300: 0.52,
			ySettle: 1,
			incentivesUsd: 0,
			feeUsd: 0,
		});
		assert.ok(buyMaker.reconErr < 1e-12);
		assert.ok(Math.abs(buyMaker.t1HalfSpread - 0.1) < 1e-12);
		assert.ok(Math.abs(buyMaker.t2Toxicity60s - -0.15) < 1e-12);
		assert.ok(Math.abs(buyMaker.m60Usd - -0.05) < 1e-12);
		assert.ok(Math.abs(buyMaker.netPnl - 2.6) < 1e-12);

		const takerFee = computeTakerFee(5, 0.5, { r: 0.05, e: 1, to: true });
		assert.equal(takerFee, 0.0625);
		const sellTaker = computeFiveTermMarkout({
			side: -1,
			shares: 5,
			fillPx: 0.5,
			midT: 0.51,
			mid60: 0.49,
			mid300: 0.45,
			ySettle: 0,
			incentivesUsd: 0,
			feeUsd: takerFee,
		});
		assert.ok(sellTaker.reconErr < 1e-12);
		assert.ok(Math.abs(sellTaker.t5Fees + takerFee) < 1e-12);
		assert.ok(Math.abs(sellTaker.netPnl - (2.5 - takerFee)) < 1e-12);
		assert.equal(computeTakerFee(10, 0.5, null), 0);
	});

	it("applies interior 0.01 tick rule, tail 0.001 ticks, and integer snapping", () => {
		assert.equal(effectiveTickSize(0.5, 0.001, false), 0.01);
		assert.equal(effectiveTickSize(0.02, 0.001, false), 0.001);
		assert.equal(effectiveTickSize(0.5, 0.001, true), 0.001);
		assert.equal(effectiveTickSize(0.5, 0.01, false), 0.01);
		assert.equal(snapToTick(0.504, 0.01, "floor"), 0.5);
		assert.equal(snapToTick(0.504, 0.01, "ceil"), 0.51);
		assert.equal(snapToTick(0.0234, 0.001, "floor"), 0.023);
	});

	it("orients complement prints into YES space and deduplicates tx-hash echoes", () => {
		const raw = [
			{
				timestamp: 1000,
				price: 0.4,
				size: 10,
				side: "BUY",
				outcome_index: 0,
				transaction_hash: "0xabc",
			},
			{
				timestamp: 1000,
				price: 0.6,
				size: 10,
				side: "SELL",
				outcome_index: 1,
				transaction_hash: "0xabc",
			},
			{
				timestamp: 1030,
				price: 0.35,
				size: 8,
				side: "BUY",
				outcome_index: 1,
				transaction_hash: "0xdef",
			},
		];
		const prints = dedupeAndOrientPrints(raw, ["Yes", "No"]);
		assert.equal(prints.length, 2);
		assert.ok(Math.abs((prints[0]?.pYes ?? 0) - 0.4) < 1e-9);
		assert.equal(prints[0]?.sideYes, "BUY");
		assert.ok(Math.abs((prints[1]?.pYes ?? 0) - 0.65) < 1e-9);
		assert.equal(prints[1]?.sideYes, "SELL");
	});

	it("verifies bit-exact prefix invariance for PricingRegimeClassifier and causal features", () => {
		const prints = Array.from({ length: 80 }, (_, k) => ({
			tsMs: 1_700_000_000_000 + k * 15_000,
			pYes: 0.5 + 0.08 * Math.sin(k / 4) + (k === 50 ? 0.05 : 0),
			size: 5 + (k % 7),
			sideYes: (k % 2 === 0 ? "BUY" : "SELL") as "BUY" | "SELL",
			txHash: `h-${k}`,
		}));
		const bars = buildCausalBars(prints, 30_000);
		const chk = verifyPrefixInvariance(bars);
		assert.ok(chk.total >= 3);
		assert.equal(chk.pass, chk.total);

		const fullFeats = extractCausalPitFeatures(bars, 1_700_005_000_000, prints);
		const k = 25;
		const prefPrints = prints.filter(
			(p) => p.tsMs <= (bars[k - 1]?.closeMs ?? 0),
		);
		const prefFeats = extractCausalPitFeatures(
			bars.slice(0, k),
			1_700_005_000_000,
			prefPrints,
		);
		const a = prefFeats[k - 1];
		const b = fullFeats[k - 1];
		assert.ok(a && b);
		assert.equal(a.rvRatio, b.rvRatio);
		assert.equal(a.rho1, b.rho1);
		assert.equal(a.ouHalfLifeBars, b.ouHalfLifeBars);
		assert.equal(a.tfi, b.tfi);
		assert.equal(a.jumpBurstRate, b.jumpBurstRate);
		assert.equal(a.barSignal.regime, b.barSignal.regime);
		assert.equal(a.snapshotSignal.regime, b.snapshotSignal.regime);
	});

	it("splits stratified chronologically by canonical eventSlug with zero overlap", () => {
		const items = [
			{
				eventSlug: "nba-a-2026-12-20",
				vertical: "sports" as const,
				eventTimeMs: 100,
			},
			{
				eventSlug: "nba-a-2026-12-20-more-markets",
				vertical: "sports" as const,
				eventTimeMs: 100,
			},
			{
				eventSlug: "nba-b-2026-12-21",
				vertical: "sports" as const,
				eventTimeMs: 200,
			},
			{
				eventSlug: "nba-c-2026-12-22",
				vertical: "sports" as const,
				eventTimeMs: 300,
			},
			{
				eventSlug: "nba-d-2026-12-23",
				vertical: "sports" as const,
				eventTimeMs: 400,
			},
			{
				eventSlug: "nba-e-2026-12-24",
				vertical: "sports" as const,
				eventTimeMs: 500,
			},
			{ eventSlug: "nba-untimed", vertical: "sports" as const, eventTimeMs: 0 },
		];
		const { dev, val, splitBySlug } = assignStratifiedChronologicalSplits(
			items,
			0.6,
		);
		assert.equal(splitBySlug.get("nba-untimed"), "DEV");
		assert.equal(splitBySlug.get("nba-a-2026-12-20"), "DEV");
		assert.equal(splitBySlug.get("nba-e-2026-12-24"), "VAL");
		const devSet = new Set(dev.map((x) => canonicalEventSlug(x.eventSlug)));
		const valSet = new Set(val.map((x) => canonicalEventSlug(x.eventSlug)));
		for (const s of devSet) assert.equal(valSet.has(s), false);
		const devTimedMax = Math.max(
			...dev.filter((x) => x.eventTimeMs > 0).map((x) => x.eventTimeMs),
		);
		const valMin = Math.min(...val.map((x) => x.eventTimeMs));
		assert.ok(valMin > devTimedMax);
	});

	it("enforces >=1s delay, strict trade-through, and print size cap on fills", () => {
		const base = 90_000;
		const prints = [
			...Array.from({ length: 40 }, (_, k) => ({
				tsMs: base + k * 30_000,
				pYes: 0.5,
				size: 10,
				sideYes: "BUY" as const,
				txHash: `p-${k}`,
			})),
			// bars[39].closeMs = base + 40 * 30_000 = 1_290_000.
			// Within 500ms (< 1s delay) -> must NOT fill even though < 0.49.
			{
				tsMs: base + 40 * 30_000 + 500,
				pYes: 0.45,
				size: 10,
				sideYes: "SELL" as const,
				txHash: "too-fast",
			},
			// At 0.49 (exact touch, NOT strict through 0.49) -> must NOT fill BUY YES at 0.49.
			{
				tsMs: base + 40 * 30_000 + 2_000,
				pYes: 0.49,
				size: 10,
				sideYes: "SELL" as const,
				txHash: "touch",
			},
			// Strict trade-through after >=1s with small size 2 -> fills exactly 2 shares.
			{
				tsMs: base + 40 * 30_000 + 5_000,
				pYes: 0.47,
				size: 2,
				sideYes: "SELL" as const,
				txHash: "fill-2",
			},
		];
		const bars = buildCausalBars(prints, 30_000);
		const market = {
			conditionId: "0xtest",
			eventSlug: "nba-fill-test",
			vertical: "sports" as const,
			source: "r2_preview" as const,
			bootId: "719b0c7712ee",
			negRisk: false,
			eventTimeMs: base,
			endDateMs: 2_000_000,
			winnerYes: 1 as const,
			fd: { r: 0.05, e: 1, to: true },
			mts: 0.01,
			hasInteriorSubCent: false,
			truncated: false,
			prints,
			bars,
			features: extractCausalPitFeatures(bars, 2_000_000, prints),
		};
		const res = simulateSingleArm(market, "A0_StaticMM", {
			rvRatioQ: 2,
			rho1Q: 0.3,
			tfiQ: 0.7,
			jumpQ: 0.2,
			skewTicks: 1,
			devSamples: 0,
		});
		assert.equal(res.fills, 1);
		assert.equal(res.shares, 2);
		assert.ok(res.maxReconErr < 1e-12);
	});

	it("computes Bonferroni, DSR, paired diffs, and catalog backtest comparison", () => {
		assert.ok(Math.abs(bonferroniThreshold(8, true) - 2.4977) < 0.01);
		assert.ok(
			deflatedSharpeRatio([1, 2, 1.5, 2.2, 1.8, 1.9, 2.1, 1.7], 1) > 0.9,
		);
		const st = eventClusteredStats([2, -1, 3, 1, 0, 5], 8);
		assert.equal(st.n, 6);
		// Sorted desc [5,3,2,1,0,-1]; dropping top 3 leaves 1 + 0 + (-1) = 0.
		assert.ok(Math.abs(st.exTop3 - 0) < 1e-4);
		const pd = pairedEventDiffStats(
			new Map([
				["a", 1],
				["b", 2],
				["c", 3],
			]),
			new Map([
				["a", 0],
				["b", 0],
				["c", 0],
			]),
			1,
		);
		assert.equal(pd.meanDiff, 2);

		const report = analyzeCatalogBacktestComparison([
			{
				runId: "r1",
				status: "done",
				summary: {
					bootId: "719b0c7712ee",
					algorithmId: "poly.market-maker.two-sided",
					catalogArms: [
						{
							spec: "base",
							fillsCount: 2,
							marketsWithFills: 1,
							settledMarkets: 1,
							settledNetUsdc: -10,
							feesUsdc: 0,
							markets: [
								{
									conditionId: "c1",
									eventSlug: "nba-1",
									settled: true,
									netUsdc: -10,
								},
							],
							fills: [
								{
									t: 1,
									conditionId: "c1",
									price: 0.5,
									shares: 5,
									markout60sCents: -2,
									markout300sCents: -1,
								},
								{
									t: 2,
									conditionId: "c1",
									price: 0.5,
									shares: 5,
									markout60sCents: -2,
									markout300sCents: -1,
								},
							],
						},
						{
							spec: "base,regimeFreezeEnabled=true",
							fillsCount: 1,
							marketsWithFills: 1,
							settledMarkets: 1,
							settledNetUsdc: -4,
							feesUsdc: 0,
							refusedByReason: { regime_freeze: 10 },
							markets: [
								{
									conditionId: "c1",
									eventSlug: "nba-1",
									settled: true,
									netUsdc: -4,
								},
							],
							fills: [
								{
									t: 1,
									conditionId: "c1",
									price: 0.5,
									shares: 5,
									markout60sCents: -1,
									markout300sCents: 0,
								},
							],
						},
					],
				},
			},
		]);
		assert.equal(report.pairs.length, 1);
		assert.equal(report.pooled.m60UsdReductionPct, 75);
		assert.equal(report.pooled.nCommonM60, 1);
		assert.equal(report.pooled.dM60C, 1);
		assert.equal(typeof report.pooled.tDM60C, "number");
		assert.equal((report.pairs[0] as { dM60C?: number }).dM60C, 1);

		const sameBootReport = analyzeCatalogBacktestComparison([
			{
				runId: "r-a",
				status: "done",
				summary: {
					bootId: "719b0c7712ee",
					catalogArms: [
						{
							spec: "base",
							fillsCount: 2,
							marketsWithFills: 2,
							settledMarkets: 1,
							settledNetUsdc: -10,
							feesUsdc: 0,
							markets: [
								{
									conditionId: "c1",
									eventSlug: "nba-1",
									settled: true,
									netUsdc: -10,
								},
								{
									conditionId: "c2",
									eventSlug: "nba-u",
									settled: false,
									netUsdc: -3,
								},
							],
							fills: [
								{
									t: 1,
									conditionId: "c1",
									price: 0.5,
									shares: 10,
									markout60sCents: -2,
									markout300sCents: -1,
								},
								{
									t: 2,
									conditionId: "c2",
									price: 0.5,
									shares: 10,
									markout60sCents: null,
									markout300sCents: 0,
								},
							],
						},
						{
							spec: "base,regimeFreezeEnabled=true",
							fillsCount: 1,
							marketsWithFills: 1,
							settledMarkets: 1,
							settledNetUsdc: -4,
							feesUsdc: 0,
							markets: [
								{
									conditionId: "c1",
									eventSlug: "nba-1",
									settled: true,
									netUsdc: -4,
								},
								{
									conditionId: "c2",
									eventSlug: "nba-u",
									settled: false,
									netUsdc: 0,
								},
							],
							fills: [
								{
									t: 1,
									conditionId: "c1",
									price: 0.5,
									shares: 10,
									markout60sCents: -1,
									markout300sCents: 0,
								},
							],
						},
					],
				},
			},
			{
				runId: "r-b",
				status: "done",
				summary: {
					bootId: "719b0c7712ee",
					catalogArms: [
						{
							spec: "base",
							fillsCount: 1,
							marketsWithFills: 1,
							settledMarkets: 1,
							settledNetUsdc: -5,
							feesUsdc: 0,
							markets: [
								{
									conditionId: "c1",
									eventSlug: "nba-1",
									settled: true,
									netUsdc: -5,
								},
							],
							fills: [
								{
									t: 1,
									conditionId: "c1",
									price: 0.5,
									shares: 5,
									markout60sCents: -4,
									markout300sCents: -2,
								},
							],
						},
						{
							spec: "base,regimeFreezeEnabled=true",
							fillsCount: 1,
							marketsWithFills: 1,
							settledMarkets: 1,
							settledNetUsdc: -2,
							feesUsdc: 0,
							markets: [
								{
									conditionId: "c1",
									eventSlug: "nba-1",
									settled: true,
									netUsdc: -2,
								},
							],
							fills: [
								{
									t: 1,
									conditionId: "c1",
									price: 0.5,
									shares: 5,
									markout60sCents: -2,
									markout300sCents: -1,
								},
							],
						},
					],
				},
			},
		]);
		assert.equal(sameBootReport.pooled.nActiveEvents, 3);
		assert.equal(sameBootReport.pooled.nCommonM60, 2);
		assert.ok(
			Math.abs(
				sameBootReport.pooled.freezeNetUsd -
					sameBootReport.pooled.ctrlNetUsd -
					sameBootReport.pooled.pairedNetDiff.totalDiff,
			) < 1e-9,
		);
		assert.equal(sameBootReport.pooled.pairedAllNetDiff.totalDiff, 12);
		assert.equal(
			(sameBootReport.pairs[0] as { ctrlMissingM60Fills?: number })
				.ctrlMissingM60Fills,
			1,
		);
		assert.equal(
			(sameBootReport.pairs[0] as { ctrlD300ToSettleUsd?: number })
				.ctrlD300ToSettleUsd,
			-9.9,
		);
	});

	it("maps Gamma outcomePrices to YES (outcome[0]) payoff without index inversion", () => {
		assert.equal(winnerYesFromOutcomePrices('["1", "0"]'), 1);
		assert.equal(winnerYesFromOutcomePrices('["0", "1"]'), 0);
		assert.equal(winnerYesFromOutcomePrices(["0.999", "0.001"]), 1);
		assert.equal(winnerYesFromOutcomePrices(["0.001", "0.999"]), 0);
		assert.equal(winnerYesFromOutcomePrices('["0.5", "0.5"]'), null);
	});

	it("runs deterministic 120-event fixture with 5-term conservation and compact JSON", () => {
		const mkts = buildFixtureMarkets(120);
		assert.equal(mkts.length, 120);
		const cohort = evaluateCohort(mkts, "fixture", {});
		assert.equal(cohort.devValOverlap, 0);
		assert.equal(cohort.lockboxEvents, 0);
		assert.equal(cohort.polarityAudit.ok, true);
		assert.ok(cohort.polarityAudit.pearsonLastY > 0.5);
		assert.ok(
			cohort.prefixPass === cohort.prefixTotal && cohort.prefixTotal > 0,
		);
		assert.ok(cohort.fiveTermReconMaxErr < 1e-9);
		assert.ok("m60DollarBleedReductionSignificant" in cohort.verdicts);
		assert.ok("m60PerShareImprovementSignificant" in cohort.verdicts);
		const a1 = cohort.val.find((r) => r.arm === "A1_PR988_BarFreeze");
		assert.ok(
			a1 &&
				typeof a1.dM60C === "number" &&
				typeof a1.tDM60C === "number" &&
				typeof a1.nCommonM60 === "number",
		);
		assert.ok(JSON.stringify(cohort).length < MAX_RESULT_BYTES);
	});
});
