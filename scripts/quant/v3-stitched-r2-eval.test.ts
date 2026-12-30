// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	assertMarketIndependence,
	assertNonLockboxRun,
	auditCrossRunOverlap,
	bonferroniThreshold,
	buildEvaluationBundle,
	canonicalEventSlug,
	compareStitchedVsReset,
	computePairedComparison,
	diagnosePrimaryLossTerm,
	evaluateArmSlice,
	matchesSlice,
	poolNonOverlappingSlices,
	type RawBacktestRun,
	type RawCatalogArm,
	type RawCatalogHealth,
	type RawMarketRow,
	RECON_TOL_USD,
	shortArmLabel,
} from "./v3-stitched-r2-eval";

function assertClose(actual: number, expected: number, tol = 1e-6): void {
	assert.ok(
		Math.abs(actual - expected) <= tol,
		`expected ${actual} to be within ${tol} of ${expected}`,
	);
}

const CLEAN_HEALTH: RawCatalogHealth = {
	bootChanges: 0,
	tapeGaps: 0,
	feedGapUnknownEvents: 0,
	readErrors: 0,
	instrumentUpdates: 10,
	bookResets: 0,
	stateLostEvents: 0,
	accountFaults: 0,
	placeRefused: 0,
	freeBalanceRejects: 0,
};

function makeMarket(overrides: Partial<RawMarketRow> = {}): RawMarketRow {
	return {
		conditionId: "0xabc1",
		eventSlug: "nba-lal-bos-2026-12-30",
		slug: "nba-lal-bos-2026-12-30-spread-home-4pt5",
		sport: "nba",
		marketType: "spreads",
		negRisk: false,
		volumeUsd: 150_000,
		liquidityUsd: 25_000,
		settled: true,
		winnerTokenId: "tok0",
		fills: 1,
		costUsdc: 2.5,
		valueUsdc: 5.0,
		netUsdc: 2.5,
		feesUsdc: 0,
		makerRebateUsdc: 0.05,
		held: [{ tokenId: "tok0", outcome: "Yes", shares: 5, costUsdc: 2.5 }],
		markout60sMeanCents: -2.0,
		markout300sMeanCents: -1.0,
		...overrides,
	};
}

function makeRun(overrides: Partial<RawBacktestRun> = {}): RawBacktestRun {
	return {
		runId: "11111111-1111-4111-8111-111111111111",
		status: "done",
		commitSha: "72e6c32bf2062003a548a63aaac959449094b9b2",
		bootId: "f777ba93c757",
		manifest: {
			bootId: "f777ba93c757",
			envPrefix: "preview/",
			bootContinuityMode: "reset",
			datasetId: null,
			datasetSplit: null,
		},
		summary: {
			bootId: "f777ba93c757",
			envPrefix: "preview/",
			catalogDetailStatus: "included",
			catalogFillsStatus: "included",
			catalogHealth: CLEAN_HEALTH,
			roots: [
				{
					root: "preview/f777ba93c757",
					objects: 100,
					bytes: 1000,
					newest: "2026-12-30T05:18:02Z",
				},
			],
			catalogArms: [],
		},
		...overrides,
	};
}

describe("v3-stitched-r2-eval guards", () => {
	it("rejects sealed lockbox boot cd7425ab858c in bootId and summary.roots", () => {
		assert.throws(
			() => assertNonLockboxRun(makeRun({ bootId: "cd7425ab858c" })),
			/LOCKBOX_VIOLATION/,
		);
		assert.throws(
			() =>
				assertNonLockboxRun(
					makeRun({
						bootId: "",
						summary: {
							...makeRun().summary,
							roots: [
								{
									root: "preview/cd7425ab858c",
									objects: 10,
									bytes: 100,
									newest: "2026-12-23T17:00:00Z",
								},
							],
						},
					}),
				),
			/LOCKBOX_VIOLATION/,
		);
		assert.throws(
			() =>
				assertNonLockboxRun(makeRun({ manifest: { datasetSplit: "lockbox" } })),
			/LOCKBOX_VIOLATION/,
		);
		assert.throws(
			() => assertNonLockboxRun(makeRun({ manifest: { datasetSplit: "all" } })),
			/LOCKBOX_VIOLATION/,
		);
		assert.doesNotThrow(() => assertNonLockboxRun(makeRun()));
	});

	it("rejects runs with freeBalanceRejects > 0 or missing before slicing", () => {
		assert.throws(
			() =>
				assertMarketIndependence(
					makeRun({
						summary: {
							...makeRun().summary,
							catalogHealth: {
								...CLEAN_HEALTH,
								freeBalanceRejects: 2,
							},
						},
					}),
				),
			/MARKET_INDEPENDENCE_VIOLATION/,
		);
		const { freeBalanceRejects: _omit, ...withoutFbr } = CLEAN_HEALTH;
		assert.throws(
			() =>
				assertMarketIndependence(
					makeRun({
						summary: {
							...makeRun().summary,
							catalogHealth: withoutFbr,
						},
					}),
				),
			/MARKET_INDEPENDENCE_VIOLATION/,
		);
		assert.doesNotThrow(() => assertMarketIndependence(makeRun()));
	});
});

describe("slices, labels, and event canonicalization", () => {
	it("strips -more-markets suffix and classifies slices deterministically", () => {
		assert.equal(
			canonicalEventSlug("nba-lal-bos-2026-12-30-more-markets"),
			"nba-lal-bos-2026-12-30",
		);
		assert.equal(
			canonicalEventSlug("NBA-LAL-BOS-2026-12-30"),
			"nba-lal-bos-2026-12-30",
		);

		const spreadHi = makeMarket({ marketType: "spreads", volumeUsd: 120_000 });
		const mlLow = makeMarket({ marketType: "moneyline", volumeUsd: 50_000 });
		const totHi = makeMarket({ marketType: "totals", volumeUsd: 500_000 });
		const otherHi = makeMarket({ marketType: null, volumeUsd: 200_000 });

		assert.equal(matchesSlice(spreadHi, "EX_TOTALS"), true);
		assert.equal(matchesSlice(spreadHi, "SPREADS_ONLY"), true);
		assert.equal(matchesSlice(spreadHi, "EX_TOTALS_VOL100K"), true);
		assert.equal(matchesSlice(spreadHi, "SPORTS_EX_TOTALS_VOL100K"), true);

		assert.equal(matchesSlice(mlLow, "EX_TOTALS"), true);
		assert.equal(matchesSlice(mlLow, "SPREADS_ONLY"), false);
		assert.equal(matchesSlice(mlLow, "EX_TOTALS_VOL100K"), false);

		assert.equal(matchesSlice(totHi, "ALL"), true);
		assert.equal(matchesSlice(totHi, "EX_TOTALS"), false);
		assert.equal(matchesSlice(totHi, "EX_TOTALS_VOL100K"), false);

		assert.equal(matchesSlice(otherHi, "EX_TOTALS"), false);
		assert.equal(matchesSlice(otherHi, "EX_TOTALS_VOL100K"), true);
		assert.equal(matchesSlice(otherHi, "SPORTS_EX_TOTALS_VOL100K"), false);
	});

	it("formats short arm labels clearly", () => {
		assert.equal(shortArmLabel("poly-maker-core"), "v2_core");
		assert.equal(
			shortArmLabel("poly-maker-oscillator-cycle"),
			"oscillator_cycle",
		);
		assert.equal(
			shortArmLabel(
				"poly-maker-intelligent,maxFeedAgeMs=5000,sellUnwindEnabled=true,netExposureCap=true,sellStrictTpCapGuard=false",
			),
			"v3_baseline_rawSELL_live",
		);
		assert.equal(
			shortArmLabel(
				"poly-maker-intelligent,entryPhase=always_open_until_expiry,maxFeedAgeMs=5000,sellUnwindEnabled=true,netExposureCap=true,sellStrictTpCapGuard=true,sellMinTpCents=2,postSellCooldownMs=30000,regimeFreezeEnabled=true",
			),
			"v3_rev41_strictTP_open_regFrz",
		);
	});
});

describe("exact 5-term markout decomposition and inferred SELL shares", () => {
	it("reconciles BUY-only, BUY+SELL round-trip, partial m60, and MTM markets to <= 1e-9", () => {
		const mBuyOnly = makeMarket({
			conditionId: "0xc1",
			eventSlug: "ev-a",
			fills: 1,
			costUsdc: 2.5,
			netUsdc: 2.5,
			held: [{ tokenId: "t1", outcome: "Yes", shares: 5, costUsdc: 2.5 }],
		});
		const mRoundTrip = makeMarket({
			conditionId: "0xc2",
			eventSlug: "ev-a-more-markets",
			fills: 2,
			costUsdc: 2.5,
			netUsdc: 0.25,
			feesUsdc: 0,
			held: [],
		});
		const mPartialM60 = makeMarket({
			conditionId: "0xc3",
			eventSlug: "ev-b",
			settled: false,
			fills: 2,
			costUsdc: 5.0,
			netUsdc: -1.0,
			held: [
				{ tokenId: "t3a", outcome: "Yes", shares: 5, costUsdc: 2.5 },
				{ tokenId: "t3b", outcome: "No", shares: 5, costUsdc: 2.5 },
			],
		});
		const mWithFee = makeMarket({
			conditionId: "0xc4",
			eventSlug: "ev-c",
			fills: 1,
			costUsdc: 2.55,
			netUsdc: -0.55,
			feesUsdc: 0.05,
			held: [{ tokenId: "t4", outcome: "Yes", shares: 5, costUsdc: 2.55 }],
		});

		const arm: RawCatalogArm = {
			spec: "poly-maker-intelligent,maxFeedAgeMs=5000,sellUnwindEnabled=true,netExposureCap=true,sellStrictTpCapGuard=true,sellMinTpCents=2,postSellCooldownMs=30000",
			hash: "h1",
			fillsCount: 6,
			marketsWithFills: 4,
			settledMarkets: 3,
			totalMarkets: 4,
			settledNetUsdc: 2.2,
			unsettledMarkets: 1,
			markout60sMeanCents: null,
			markout300sMeanCents: null,
			feesUsdc: 0.05,
			makerRebateUsdc: 0.2,
			markets: [mBuyOnly, mRoundTrip, mPartialM60, mWithFee],
			fills: [
				{
					t: 1,
					conditionId: "0xc1",
					tokenId: "t1",
					price: 0.5,
					shares: 5,
					markout60sCents: -2,
					markout300sCents: 1,
				},
				{
					t: 2,
					conditionId: "0xc2",
					tokenId: "t2",
					price: 0.5,
					shares: 5,
					markout60sCents: 1,
					markout300sCents: 2,
				},
				{
					t: 3,
					conditionId: "0xc2",
					tokenId: "t2",
					price: 0.55,
					shares: 5,
					markout60sCents: 2,
					markout300sCents: 3,
				},
				{
					t: 4,
					conditionId: "0xc3",
					tokenId: "t3a",
					price: 0.5,
					shares: 5,
					markout60sCents: -3,
					markout300sCents: null,
				},
				{
					t: 5,
					conditionId: "0xc3",
					tokenId: "t3b",
					price: 0.5,
					shares: 5,
					markout60sCents: null,
					markout300sCents: null,
				},
				{
					t: 6,
					conditionId: "0xc4",
					tokenId: "t4",
					price: 0.5,
					shares: 5,
					markout60sCents: -4,
					markout300sCents: -5,
				},
			],
		};

		const res = evaluateArmSlice({
			runId: "r1",
			bootLabel: "run1",
			arm,
			slice: "ALL",
		});

		assert.equal(res.t1SplitAvailable, false);
		assert.ok(res.fiveTermReconErrUsd <= RECON_TOL_USD);
		assertClose(res.inferredSellShares, 5, 1e-9);
		assertClose(res.matchedPairShares, 5, 1e-9);
		assertClose(res.matchedSharePct ?? Number.NaN, 50, 1e-9);
		assertClose(res.medianPairCost ?? Number.NaN, 1.0, 1e-9);
		assert.equal(res.eventCountActive, 3);
		assertClose(res.eventNetsBySlug["ev-a"] ?? Number.NaN, 2.75, 1e-9);
		assertClose(res.m60Usd, -0.3, 1e-9);
		assert.equal(res.t2IncentivesUsd, 0);
		assertClose(res.t5FeesUsd, -0.05, 1e-9);
		assertClose(res.settledNetUsdc, 2.2, 1e-9);
		assertClose(res.mtmNetUsdc, 1.2, 1e-9);
		assertClose(res.makerRebateUsdc, 0.2, 1e-9);
	});
});

describe("Bonferroni thresholds, paired t, continuity diff, overlap, and diagnosis", () => {
	it("computes standard one-sided and two-sided Bonferroni z values", () => {
		assertClose(bonferroniThreshold(1, false), 1.64485, 1e-4);
		assertClose(bonferroniThreshold(4, false), 2.2414, 1e-3);
		assertClose(bonferroniThreshold(6, false), 2.394, 1e-3);
		assertClose(bonferroniThreshold(10, false), 2.5758, 1e-3);
		assertClose(bonferroniThreshold(4, true), 2.4977, 1e-3);
	});

	it("computes paired event-clustered t, stitched-vs-reset diff, and cross-run overlap", () => {
		const armA: RawCatalogArm = {
			spec: "poly-maker-intelligent,maxFeedAgeMs=5000,sellUnwindEnabled=true,netExposureCap=true,sellStrictTpCapGuard=false",
			hash: "ha",
			fillsCount: 3,
			marketsWithFills: 3,
			settledMarkets: 3,
			totalMarkets: 3,
			settledNetUsdc: -6,
			unsettledMarkets: 0,
			markout60sMeanCents: -4,
			markout300sMeanCents: -5,
			feesUsdc: 0,
			makerRebateUsdc: 0,
			markets: [
				makeMarket({ conditionId: "0x1", eventSlug: "e1", netUsdc: -2 }),
				makeMarket({ conditionId: "0x2", eventSlug: "e2", netUsdc: -3 }),
				makeMarket({ conditionId: "0x3", eventSlug: "e3", netUsdc: -1 }),
			],
			fills: [
				{
					t: 1,
					conditionId: "0x1",
					tokenId: "t",
					price: 0.5,
					shares: 5,
					markout60sCents: -4,
					markout300sCents: -5,
				},
				{
					t: 2,
					conditionId: "0x2",
					tokenId: "t",
					price: 0.5,
					shares: 5,
					markout60sCents: -4,
					markout300sCents: -5,
				},
				{
					t: 3,
					conditionId: "0x3",
					tokenId: "t",
					price: 0.5,
					shares: 5,
					markout60sCents: -4,
					markout300sCents: -5,
				},
			],
		};
		const armB: RawCatalogArm = {
			...armA,
			spec: "poly-maker-intelligent,maxFeedAgeMs=5000,sellUnwindEnabled=true,netExposureCap=true,sellStrictTpCapGuard=true,sellMinTpCents=2,postSellCooldownMs=30000",
			hash: "hb",
			settledNetUsdc: -1.5,
			markets: [
				makeMarket({ conditionId: "0x1", eventSlug: "e1", netUsdc: -0.5 }),
				makeMarket({ conditionId: "0x2", eventSlug: "e2", netUsdc: -0.5 }),
				makeMarket({ conditionId: "0x3", eventSlug: "e3", netUsdc: -0.5 }),
			],
		};
		const mA = evaluateArmSlice({
			runId: "r1",
			bootLabel: "stitched",
			arm: armA,
			slice: "ALL",
		});
		const mB = evaluateArmSlice({
			runId: "r1",
			bootLabel: "stitched",
			arm: armB,
			slice: "ALL",
		});
		const paired = computePairedComparison({
			arm: mB,
			baseline: mA,
			nTrials: 2,
		});
		assert.equal(paired.nPairedEvents, 3);
		assertClose(paired.diffTotalUsd, 4.5, 1e-9);
		assertClose(paired.diffMeanUsd, 1.5, 1e-9);
		assert.ok(paired.tPaired !== null && paired.tPaired > 2);

		const runStitched = makeRun({
			runId: "s1",
			manifest: { bootContinuityMode: "stitched" },
			summary: {
				...makeRun().summary,
				catalogArms: [armA, armB],
			},
		});
		const runReset = makeRun({
			runId: "r0",
			manifest: { bootContinuityMode: "reset" },
			summary: {
				...makeRun().summary,
				catalogArms: [{ ...armA, fillsCount: 5 }, armB],
			},
		});
		const cmp = compareStitchedVsReset(runStitched, runReset);
		assert.equal(cmp.rootsExactMatch, true);
		assert.equal(cmp.arms[0]?.deltaFills, -2);

		const overlap = auditCrossRunOverlap([
			{ label: "stitched", run: runStitched },
			{ label: "reset", run: runReset },
		]);
		assert.equal(overlap.duplicateConditionCount, 3);
		assert.equal(overlap.uniqueConditions, 3);

		const diag = diagnosePrimaryLossTerm(mA, bonferroniThreshold(2, false));
		assert.equal(diag.primaryLossTerm, "T4_MACRO_DRIFT");
		assert.equal(diag.promotionVerdict, "BLOCK RELEASE");

		const bundle = buildEvaluationBundle({
			labeledRuns: [
				{ label: "run-stitched", run: runStitched },
				{ label: "run-reset", run: runReset },
			],
		});
		assert.ok(bundle.stitchedVsReset !== null);
		assert.equal(bundle.nTrials, 4);
	});

	it("pools disjoint runs cleanly and rejects duplicate (root, conditionId) pairs", () => {
		const arm1: RawCatalogArm = {
			spec: "poly-maker-core",
			hash: "hc",
			fillsCount: 1,
			marketsWithFills: 1,
			settledMarkets: 1,
			totalMarkets: 1,
			settledNetUsdc: -1,
			unsettledMarkets: 0,
			markout60sMeanCents: -2,
			markout300sMeanCents: -3,
			feesUsdc: 0,
			makerRebateUsdc: 0,
			markets: [
				makeMarket({ conditionId: "0xa1", eventSlug: "ev-1", netUsdc: -1 }),
			],
			fills: [
				{
					t: 1,
					conditionId: "0xa1",
					tokenId: "t",
					price: 0.5,
					shares: 5,
					markout60sCents: -2,
					markout300sCents: -3,
				},
			],
		};
		const arm2: RawCatalogArm = {
			...arm1,
			settledNetUsdc: 3,
			markets: [
				makeMarket({ conditionId: "0xb2", eventSlug: "ev-2", netUsdc: 3 }),
			],
			fills: [
				{
					t: 2,
					conditionId: "0xb2",
					tokenId: "t",
					price: 0.5,
					shares: 5,
					markout60sCents: 4,
					markout300sCents: 5,
				},
			],
		};
		const runA = makeRun({
			runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			summary: { ...makeRun().summary, catalogArms: [arm1] },
		});
		const runB = makeRun({
			runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			bootId: "2eff17b03dec",
			summary: {
				...makeRun().summary,
				bootId: "2eff17b03dec",
				roots: [
					{
						root: "preview/2eff17b03dec",
						objects: 10,
						bytes: 100,
						newest: "2026-12-28T19:00:00Z",
					},
				],
				catalogArms: [arm2],
			},
		});
		const pooledBundle = buildEvaluationBundle({
			labeledRuns: [
				{ label: "rA", run: runA },
				{ label: "rB", run: runB },
			],
			poolLabels: ["rA", "rB"],
		});
		const allPooled = pooledBundle.pooledSlices.find((s) => s.slice === "ALL");
		assert.ok(allPooled);
		assert.equal(allPooled.fillsCount, 2);
		assertClose(allPooled.settledNetUsdc, 2, 1e-9);
		assertClose(allPooled.m60Usd, 0.1, 1e-9);
		assert.ok(allPooled.fiveTermReconErrUsd <= RECON_TOL_USD);
		assert.equal(pooledBundle.pooledBareConditionOverlaps, 0);

		const dupRun = makeRun({
			runId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
			summary: { ...makeRun().summary, catalogArms: [arm1] },
		});
		assert.throws(
			() =>
				poolNonOverlappingSlices({
					labeledRuns: [
						{ label: "rA", run: runA },
						{ label: "rDup", run: dupRun },
					],
					sliceMetrics: [],
				}),
			/POOL_OVERLAP_VIOLATION/,
		);
	});
});
