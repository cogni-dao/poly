// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { KnowledgeEntryIdSchema } from "@cogni/knowledge-store";
import { describe, expect, it } from "vitest";
import { AlgorithmNetPnlParamsSchema } from "@/bootstrap/capabilities/algorithm-net-pnl-calculator";
import {
	buildGoalDaoProfitUpdateEntry,
	buildMakerNetPnlKpiPayload,
	buildPortfolioNetPnlKpiPayload,
	mergeGoalKpiBindings,
	resolveNetPnlMetricId,
	resolvePortfolioNetPnlMetricId,
} from "@/features/algorithms/market-maker/kpi-binding";
import {
	compareMarketMakerVersions,
	evaluateMakerLaneSnapshot,
	type MakerLaneEvaluationInput,
	reconcileActivityWithLedger,
} from "@/features/algorithms/market-maker/v0-v1-comparison";
import {
	extractAlgorithmNetPnlUnavailableReason,
	isGoalDaoProfitMetricBound,
	parseAlgorithmLaneMetadata,
} from "../../../../../scripts/quant/v0-vs-v1-compare";

const T0 = Date.parse("2026-12-15T23:00:00Z");

function baseLaneInput(
	overrides: Partial<MakerLaneEvaluationInput> = {},
): MakerLaneEvaluationInput {
	return {
		label: "v0_prod",
		env: "production",
		billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
		walletAddress: "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296",
		buildSha: "657922adef4286056e360a6fa1fa4f2a97446100",
		plannerDigest: "8bd20a6e",
		engineVersion: "v0",
		realizedLegCap: false,
		writerGuardStatus: "applied",
		sinceMs: T0,
		untilMs: T0 + 3_600_000,
		fills: [],
		marks: {},
		cancel: {
			status: "available",
			n: 25,
			censored: 0,
			p50Ms: 120,
			p95Ms: 420,
			buildSha: "657922a",
			expectedBuildSha: "657922a",
		},
		windowNetPnl: { status: "available", valueUsdc: 1.5, reason: null },
		kpiNetPnl7d: {
			status: "available",
			valueUsdc: 1.5,
			reason: null,
			metricId: "maker-net-pnl-7d",
			goalBound: true,
		},
		...overrides,
	};
}

describe("v0-vs-v1 comparison, markout provenance, and v2 promotion gate", () => {
	it("computes matched vs unmatched inventory, RN1 delta, and enforces all v2PromotionGate checks", () => {
		const cid = "0xaaa";
		const v0 = baseLaneInput({
			fills: [
				{
					conditionId: cid,
					tokenId: "A",
					side: "BUY",
					shares: 10,
					price: 0.48,
					timestampMs: T0 + 1_000,
				},
				{
					conditionId: cid,
					tokenId: "B",
					side: "BUY",
					shares: 5,
					price: 0.5,
					timestampMs: T0 + 2_000,
				},
			],
			ledgerLegs: [
				{
					conditionId: cid,
					tokenId: "A",
					side: "BUY",
					fillsCount: 1,
					shares: 10,
					notionalUsd: 4.8,
					vwap: 0.48,
				},
				{
					conditionId: cid,
					tokenId: "B",
					side: "BUY",
					fillsCount: 1,
					shares: 5,
					notionalUsd: 2.5,
					vwap: 0.5,
				},
			],
			rn1Fills: [
				{
					conditionId: cid,
					tokenId: "A",
					side: "BUY",
					shares: 20,
					price: 0.49,
					timestampMs: T0 + 500,
				},
				{
					conditionId: cid,
					tokenId: "B",
					side: "BUY",
					shares: 20,
					price: 0.51,
					timestampMs: T0 + 600,
				},
			],
			marks: { [cid]: { closed: true, tokenPrices: { A: 0, B: 1 } } },
			bookMidSamplesByCondition: {
				[cid]: [
					{ tokenId: "A", timestampMs: T0 + 31_000, mid: 0.47 },
					{ tokenId: "A", timestampMs: T0 + 61_000, mid: 0.46 },
					{ tokenId: "B", timestampMs: T0 + 32_000, mid: 0.51 },
					{ tokenId: "B", timestampMs: T0 + 62_000, mid: 0.52 },
				],
			},
			cancel: {
				status: "available",
				n: 30,
				censored: 0,
				p50Ms: 300,
				p95Ms: 1200,
				buildSha: "657922ad",
				expectedBuildSha: "657922ad",
			},
		});

		// 10 settled markets x 15 fills each = 150 fills meeting canary sample floor.
		const v1CondIds = Array.from(
			{ length: 10 },
			(_, idx) => `0x${String(idx + 1).padStart(3, "0")}`,
		);
		const v1Fills = v1CondIds.flatMap((c) => [
			...Array.from({ length: 8 }, () => ({
				conditionId: c,
				tokenId: "A",
				side: "BUY" as const,
				shares: 2,
				price: 0.47,
				timestampMs: T0 + 1_000,
			})),
			...Array.from({ length: 7 }, () => ({
				conditionId: c,
				tokenId: "B",
				side: "BUY" as const,
				shares: 2,
				price: 0.49,
				timestampMs: T0 + 2_000,
			})),
		]);
		const v1Marks = Object.fromEntries(
			v1CondIds.map((c) => [c, { closed: true, tokenPrices: { A: 1, B: 0 } }]),
		);
		const v1Mids = Object.fromEntries(
			v1CondIds.map((c) => [
				c,
				[
					{ tokenId: "A", timestampMs: T0 + 31_000, mid: 0.48 },
					{ tokenId: "A", timestampMs: T0 + 61_000, mid: 0.49 },
					{ tokenId: "B", timestampMs: T0 + 32_000, mid: 0.5 },
					{ tokenId: "B", timestampMs: T0 + 62_000, mid: 0.51 },
				],
			]),
		);
		const v1Legs = v1CondIds.flatMap((c) => [
			{
				conditionId: c,
				tokenId: "A",
				side: "BUY",
				fillsCount: 1,
				shares: 16,
				notionalUsd: 7.52,
				vwap: 0.47,
			},
			{
				conditionId: c,
				tokenId: "B",
				side: "BUY",
				fillsCount: 1,
				shares: 14,
				notionalUsd: 6.86,
				vwap: 0.49,
			},
		]);

		const v1 = baseLaneInput({
			label: "v1_candidate",
			env: "candidate-a",
			billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
			engineVersion: "v1",
			realizedLegCap: false,
			plannerDigest: "c411a80489fcf13d13e582a3fdbafce85b7758db",
			fills: v1Fills,
			ledgerLegs: v1Legs,
			marks: {
				[cid]: { closed: true, tokenPrices: { A: 0, B: 1 } },
				...v1Marks,
			},
			bookMidSamplesByCondition: v1Mids,
			cancel: {
				status: "available",
				n: 40,
				censored: 0,
				p50Ms: 90,
				p95Ms: 350,
				buildSha: "340ca5f",
				expectedBuildSha: "340ca5f",
			},
			windowNetPnl: { status: "available", valueUsdc: 6.2, reason: null },
			kpiNetPnl7d: {
				status: "unavailable",
				valueUsdc: null,
				reason: "not_deployed",
				metricId: null,
				goalBound: null,
			},
		});

		const report = compareMarketMakerVersions({
			generatedAtIso: new Date(T0 + 3_600_000).toISOString(),
			window: { sinceMs: T0, untilMs: T0 + 3_600_000 },
			v0,
			v1,
		});

		expect(report.v0.inventory.totalMatchedShares).toBe(5);
		expect(report.v0.inventory.totalUnmatchedShares).toBe(5);
		expect(report.v0.inventory.matchedShareRatio).toBeCloseTo(10 / 15, 6);
		expect(report.v0.inventory.weightedPairCost).toBeCloseTo(0.98, 6);
		expect(report.v0.inventory.rn1WeightedPairCost).toBeCloseTo(1.0, 6);
		expect(report.v0.inventory.deltaVsRn1Cents).toBeCloseTo(-2.0, 6);
		expect(report.v0.markout30s.source).toBe("book_mid");
		expect(report.v0.markout60s.source).toBe("book_mid");

		expect(report.v1.inventory.settledMarkets).toBe(10);
		expect(report.v1.inventory.totalFills).toBe(150);
		expect(report.v1.reconciliation.status).toBe("matched");
		expect(report.deltas.cancelP95Ms).toBe(-850);
		expect(report.v2PromotionGate.ready).toBe(true);
		expect(report.v2PromotionGate.prodGoalBound).toBe(true);
		expect(report.v2PromotionGate.candidateGoalBound).toBeNull();
		expect(report.v2PromotionGate.unmetPrerequisites).toEqual([]);
	});

	it("returns null P&L when marks are absent and enforces v0 baseline, Rule 7, book_mid source, and digest purity gates", () => {
		const report = compareMarketMakerVersions({
			generatedAtIso: new Date(T0 + 3_600_000).toISOString(),
			window: { sinceMs: T0, untilMs: T0 + 3_600_000 },
			v0: baseLaneInput({
				realizedLegCap: true,
				writerGuardStatus: "unavailable",
				writerGuardReason: "recent_attempts_timeout",
				engineVersion: "unknown",
				plannerDigestConflict: true,
				plannerDigestUnavailableReason: "loki_truncated",
				kpiNetPnl7d: {
					status: "unavailable",
					valueUsdc: null,
					reason: "not_deployed",
					metricId: null,
					goalBound: false,
				},
			}),
			v1: baseLaneInput({
				label: "v1_candidate",
				env: "candidate-a",
				engineVersion: "unknown",
				realizedLegCap: true,
				plannerDigest: null,
				plannerDigestConflict: true,
				plannerDigestUnavailableReason: "loki_truncated",
				writerGuardStatus: "unavailable",
				writerGuardReason: "recent_attempts_truncated",
				windowNetPnl: {
					status: "unavailable",
					valueUsdc: null,
					reason: "no_settled_markets_in_window",
				},
				fills: [
					{
						conditionId: "0x1",
						tokenId: "A",
						side: "BUY",
						shares: 5,
						price: 0.48,
						timestampMs: T0 + 1_000,
					},
					{
						conditionId: "0x1",
						tokenId: "B",
						side: "BUY",
						shares: 5,
						price: 0.5,
						timestampMs: T0 + 2_000,
					},
				],
				tradesByCondition: {
					"0x1": [
						{ tokenId: "A", timestampMs: T0 + 31_000, price: 0.5, size: 5 },
						{ tokenId: "A", timestampMs: T0 + 61_000, price: 0.5, size: 5 },
						{ tokenId: "B", timestampMs: T0 + 32_000, price: 0.5, size: 5 },
						{ tokenId: "B", timestampMs: T0 + 62_000, price: 0.5, size: 5 },
					],
				},
				marks: {},
				kpiNetPnl7d: {
					status: "unavailable",
					valueUsdc: null,
					reason: "not_deployed",
					metricId: null,
					goalBound: null,
				},
			}),
		});

		expect(report.v1.inventory.markedMarkets).toBe(0);
		expect(report.v1.inventory.matchedPnlUsd).toBeNull();
		expect(report.v1.inventory.residualPnlUsd).toBeNull();
		expect(report.v1.inventory.markedTotalPnlUsd).toBeNull();
		expect(report.v2PromotionGate.ready).toBe(false);
		expect(report.v2PromotionGate.prodGoalBound).toBe(false);
		expect(report.v2PromotionGate.unmetPrerequisites).toEqual(
			expect.arrayContaining([
				"v0_writer_guard_recent_attempts_timeout",
				"v0_engine_version_unknown",
				"v0_realized_leg_cap_non_compliant",
				"v0_planner_digest_loki_truncated",
				"v0_multiple_planner_digests_in_window",
				"v1_writer_guard_recent_attempts_truncated",
				"v1_engine_version_unknown",
				"v1_realized_leg_cap_non_compliant",
				"v1_planner_digest_loki_truncated",
				"v1_multiple_planner_digests_in_window",
				"v1_settled_markets_0_lt_10",
				"v1_fills_2_lt_150",
				"v1_markout_30s_source_trade_tape_proxy",
				"v1_markout_60s_source_trade_tape_proxy",
				"v1_window_net_pnl_no_settled_markets_in_window",
				"prod_goal_dao_profit_kpi_unbound",
			]),
		);
	});

	it("keeps trade_tape_proxy strictly separate from book_mid and tracks missingness", () => {
		const snap = evaluateMakerLaneSnapshot(
			baseLaneInput({
				fills: [
					{
						conditionId: "0xc1",
						tokenId: "A",
						side: "BUY",
						shares: 5,
						price: 0.45,
						timestampMs: T0 + 1_000,
					},
					{
						conditionId: "0xc2",
						tokenId: "A",
						side: "BUY",
						shares: 5,
						price: 0.45,
						timestampMs: T0 + 1_000,
					},
				],
				bookMidSamplesByCondition: {
					"0xc1": [{ tokenId: "A", timestampMs: T0 + 31_000, mid: 0.47 }],
				},
				tradesByCondition: {
					"0xc2": [
						{ tokenId: "A", timestampMs: T0 + 31_000, price: 0.41, size: 10 },
					],
				},
			}),
		);
		expect(snap.markout30s.source).toBe("book_mid");
		expect(snap.markout30s.n).toBe(1);
		expect(snap.markout30s.mean).toBeCloseTo(0.02, 6);
		expect(snap.markout30s.missingCount).toBe(1);
		expect(snap.markout30s.partial).toBe(true);
		expect(snap.markout60s.source).toBe("trade_tape_proxy");
		expect(snap.markout60s.n).toBe(1);
		expect(snap.markout60s.missingCount).toBe(1);
		expect(snap.markout60s.partial).toBe(true);

		const emptySnap = evaluateMakerLaneSnapshot(
			baseLaneInput({
				fills: [
					{
						conditionId: "0xc3",
						tokenId: "A",
						side: "BUY",
						shares: 5,
						price: 0.45,
						timestampMs: T0 + 1_000,
					},
				],
			}),
		);
		expect(emptySnap.markout30s.source).toBe("missing");
		expect(emptySnap.markout30s.missingCount).toBe(1);
		expect(emptySnap.markout60s.source).toBe("missing");
		expect(emptySnap.markout60s.missingCount).toBe(1);
	});

	it("reconciles /v2/activity fills with ledger legs, excludes contaminated conditions on both sides, and fails closed on truncation", () => {
		const fills = [
			{
				conditionId: "0xabc",
				tokenId: "A",
				side: "BUY",
				shares: 5,
				price: 0.48,
				timestampMs: T0 + 1_000,
			},
			{
				conditionId: "0xdirty",
				tokenId: "A",
				side: "BUY",
				shares: 9,
				price: 0.5,
				timestampMs: T0 + 1_500,
			},
		];
		const legs = [
			{
				conditionId: "0xabc",
				tokenId: "A",
				side: "BUY",
				fillsCount: 1,
				shares: 5,
				notionalUsd: 2.4,
				vwap: 0.48,
			},
			{
				conditionId: "0xdirty",
				tokenId: "A",
				side: "BUY",
				fillsCount: 2,
				shares: 9,
				notionalUsd: 4.5,
				vwap: 0.5,
			},
		];
		const matched = reconcileActivityWithLedger({
			activityFills: fills,
			sinceMs: T0,
			untilMs: T0 + 10_000,
			contaminated: new Set(["0xdirty"]),
			ledgerLegs: legs,
		});
		expect(matched.status).toBe("matched");
		expect(matched.activityConditionCount).toBe(1);

		const truncated = reconcileActivityWithLedger({
			activityFills: fills,
			sinceMs: T0,
			untilMs: T0 + 10_000,
			contaminated: new Set(),
			ledgerLegs: legs,
			ledgerFillsTruncated: true,
		});
		expect(truncated.status).toBe("unavailable");
		expect(truncated.reason).toBe("ledger_fills_truncated");
	});
});

describe("CLI wire parsers and KPI binding builder", () => {
	it("parses engineVersion and newest Loki planner_digest without classifying withdrawn realizedLegCap or non-v0/v1 versions", () => {
		expect(
			parseAlgorithmLaneMetadata({
				algorithms: [
					{
						algorithmId: "poly.market-maker.two-sided",
						effectiveConfig: { config: { realizedLegCap: false } },
					},
				],
			}),
		).toEqual({
			engineVersion: "v0",
			plannerDigest: null,
			plannerDigestConflict: false,
			plannerDigestUnavailableReason: null,
			realizedLegCap: false,
		});

		// Never misclassify explicit future/non-v0 version as "v0" when realizedLegCap === false,
		// and never treat configDigest as plannerDigest
		expect(
			parseAlgorithmLaneMetadata({
				algorithms: [
					{
						algorithmId: "poly.market-maker.two-sided",
						effectiveConfig: {
							configDigest: "cfg-hash-not-planner-digest",
							config: { engineVersion: "v2", realizedLegCap: false },
						},
					},
				],
			}),
		).toEqual({
			engineVersion: "unknown",
			plannerDigest: null,
			plannerDigestConflict: false,
			plannerDigestUnavailableReason: null,
			realizedLegCap: false,
		});

		// Rule 7 contradiction: realizedLegCap === true must yield "unknown" even with explicit engineVersion
		expect(
			parseAlgorithmLaneMetadata({
				algorithms: [
					{
						algorithmId: "poly.market-maker.two-sided",
						effectiveConfig: {
							config: { engineVersion: "v1", realizedLegCap: true },
						},
					},
				],
			}),
		).toEqual({
			engineVersion: "unknown",
			plannerDigest: null,
			plannerDigestConflict: false,
			plannerDigestUnavailableReason: null,
			realizedLegCap: true,
		});

		// Filters entry_scan lines, requires strict billing_account_id match, picks newest timestamp, and flags digest pooling
		expect(
			parseAlgorithmLaneMetadata(
				{
					algorithms: [
						{
							algorithmId: "poly.market-maker.two-sided",
							effectiveConfig: {
								config: { engineVersion: "v1", realizedLegCap: false },
							},
						},
					],
				},
				{
					billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
					lokiRankLines: [
						{
							line: JSON.stringify({
								event: "poly.market_maker.rank",
								phase: "entry_scan",
								time: "2026-12-16T01:05:00.000Z",
								billing_account_id: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
								planner_digest: "should-ignore-entry-scan",
							}),
						},
						{
							line: JSON.stringify({
								event: "poly.market_maker.rank",
								time: "2026-12-16T01:05:00.000Z",
								planner_digest: "should-ignore-missing-account",
							}),
						},
						{
							line: JSON.stringify({
								event: "poly.market_maker.rank",
								time: "2026-12-16T01:01:00.000Z",
								billing_account_id: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
								planner_digest: "8bd20a6e48b83206061046abdd9805b3d26e131e",
							}),
						},
						{
							line: JSON.stringify({
								event: "poly.market_maker.rank",
								time: "2026-12-16T01:04:00.000Z",
								billing_account_id: "other-account",
								planner_digest: "ffffffffffffffffffffffffffffffffffffffff",
							}),
						},
						{
							line: JSON.stringify({
								event: "poly.market_maker.rank",
								time: "2026-12-16T01:03:00.000Z",
								billing_account_id: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
								planner_digest: "c411a80489fcf13d13e582a3fdbafce85b7758db",
							}),
						},
					],
				},
			),
		).toEqual({
			engineVersion: "v1",
			plannerDigest: "c411a80489fcf13d13e582a3fdbafce85b7758db",
			plannerDigestConflict: true,
			plannerDigestUnavailableReason: null,
			realizedLegCap: false,
		});

		expect(
			parseAlgorithmLaneMetadata({
				algorithms: [
					{
						algorithmId: "poly.market-maker.two-sided",
						effectiveConfig: { config: { realizedLegCap: true } },
					},
				],
			}),
		).toEqual({
			engineVersion: "unknown",
			plannerDigest: null,
			plannerDigestConflict: false,
			plannerDigestUnavailableReason: null,
			realizedLegCap: true,
		});

		expect(
			parseAlgorithmLaneMetadata({
				algorithms: [
					{
						algorithmId: "poly.market-maker.two-sided",
						effectiveConfig: { config: {} },
					},
				],
			}),
		).toEqual({
			engineVersion: "unknown",
			plannerDigest: null,
			plannerDigestConflict: false,
			plannerDigestUnavailableReason: null,
			realizedLegCap: null,
		});

		expect(
			isGoalDaoProfitMetricBound(
				{
					goals: [
						{
							id: "goal-dao-profit",
							kpis: [
								{
									binding: { metricId: "maker-net-pnl-7d" },
									metric: { id: "maker-net-pnl-7d" },
								},
							],
						},
					],
				},
				"maker-net-pnl-7d",
			),
		).toBe(true);
	});

	it("validates prod and non-prod KPI slugs against KnowledgeEntryIdSchema and SLUG_RE", () => {
		const slugRe = /^[a-z0-9]+(-[a-z0-9]+){0,3}$/;
		const prodId = resolveNetPnlMetricId(
			"2aa53f4c-65bd-40af-8b53-b41722e39d4f",
		);
		const candId = resolveNetPnlMetricId(
			"cbc751e0-e86f-48bb-9655-891e2be67ba5",
		);
		expect(prodId).toBe("maker-net-pnl-7d");
		expect(candId).toBe("maker-pnl-cbc751e0");
		expect(KnowledgeEntryIdSchema.safeParse(prodId).success).toBe(true);
		expect(KnowledgeEntryIdSchema.safeParse(candId).success).toBe(true);
		expect(slugRe.test(prodId)).toBe(true);
		expect(slugRe.test(candId)).toBe(true);

		const candPayload = buildMakerNetPnlKpiPayload(
			"cbc751e0-e86f-48bb-9655-891e2be67ba5",
		);
		expect(
			KnowledgeEntryIdSchema.safeParse(candPayload.metricEntry.id).success,
		).toBe(true);

		const payload = buildMakerNetPnlKpiPayload(
			"2aa53f4c-65bd-40af-8b53-b41722e39d4f",
		);
		expect(payload.metricSpec.calculatorId).toBe("poly.algorithm-net-pnl@1");
		expect(
			payload.metricSpec.brief.summary.split(/\s+/).length,
		).toBeLessThanOrEqual(25);

		const merged = mergeGoalKpiBindings(
			[
				{
					metricId: "existing-guardrail",
					comparator: "gte",
					target: { value: 1, unit: "usdc" },
				},
			],
			payload.kpiBinding,
		);
		expect(merged).toHaveLength(2);
		expect(() =>
			mergeGoalKpiBindings("malformed", payload.kpiBinding),
		).toThrow();

		const updateEntry = buildGoalDaoProfitUpdateEntry(
			{
				id: "goal-dao-profit",
				domain: "mission",
				title: "Grow DAO profit",
				content: "Body",
				useWhen: null,
				entryType: "goal",
				tags: null,
				kpiBindings: [],
			},
			payload.kpiBinding,
		);
		expect("useWhen" in updateEntry).toBe(false);
		expect("tags" in updateEntry).toBe(false);
		expect(updateEntry.kpiBindings).toEqual([payload.kpiBinding]);
	});

	it("builds additive portfolio-net-pnl-7d KPI payload without disturbing maker-net-pnl-7d", () => {
		const slugRe = /^[a-z0-9]+(-[a-z0-9]+){0,3}$/;
		const prodId = resolvePortfolioNetPnlMetricId(
			"2aa53f4c-65bd-40af-8b53-b41722e39d4f",
		);
		const candId = resolvePortfolioNetPnlMetricId(
			"cbc751e0-e86f-48bb-9655-891e2be67ba5",
		);
		expect(prodId).toBe("portfolio-net-pnl-7d");
		expect(candId).toBe("portfolio-pnl-cbc751e0");
		expect(KnowledgeEntryIdSchema.safeParse(prodId).success).toBe(true);
		expect(KnowledgeEntryIdSchema.safeParse(candId).success).toBe(true);
		expect(slugRe.test(prodId)).toBe(true);
		expect(slugRe.test(candId)).toBe(true);

		const portfolioPayload = buildPortfolioNetPnlKpiPayload(
			"2aa53f4c-65bd-40af-8b53-b41722e39d4f",
		);
		expect(portfolioPayload.metricSpec.calculatorId).toBe(
			"poly.algorithm-net-pnl@1",
		);
		expect(
			AlgorithmNetPnlParamsSchema.safeParse(portfolioPayload.metricSpec.params)
				.success,
		).toBe(true);
		expect(portfolioPayload.metricSpec.params).toEqual({
			algorithm_id: "all",
			billing_account_id: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
			mode: "live",
			days: 7,
			output: "net_pnl",
		});
		expect(
			portfolioPayload.metricSpec.brief.summary.split(/\s+/).length,
		).toBeLessThanOrEqual(25);
		expect(
			portfolioPayload.metricSpec.brief.justification.split(/\s+/).length,
		).toBeLessThanOrEqual(25);

		const merged = mergeGoalKpiBindings(
			[
				{
					metricId: "poly-rewards-usdc-7d",
					comparator: "gte",
					target: { value: 10, unit: "usdc" },
				},
				{
					metricId: "maker-net-pnl-7d",
					comparator: "gte",
					target: { value: 0, unit: "usdc" },
				},
			],
			portfolioPayload.kpiBinding,
		);
		expect(merged.map((b) => b.metricId)).toEqual([
			"poly-rewards-usdc-7d",
			"maker-net-pnl-7d",
			"portfolio-net-pnl-7d",
		]);
	});

	it("enforces v0 digest/baseline presence, unmatured tail partialness, markout sample floor, and P3 improvement over v0", () => {
		const v0MissingDigestAndBaseline = baseLaneInput({
			plannerDigest: null,
			fills: [],
		});
		const v1InsufficientSamples = baseLaneInput({
			label: "v1_candidate",
			env: "candidate-a",
			engineVersion: "v1",
			realizedLegCap: false,
			fills: [
				{
					conditionId: "0x1",
					tokenId: "A",
					side: "BUY",
					shares: 5,
					price: 0.48,
					timestampMs: T0 + 1_000,
				},
				{
					conditionId: "0x1",
					tokenId: "A",
					side: "BUY",
					shares: 5,
					price: 0.48,
					timestampMs: T0 + 3_580_000, // unmatured by T0 + 3_600_000 for 30s and 60s
				},
			],
			bookMidSamplesByCondition: {
				"0x1": [
					{ tokenId: "A", timestampMs: T0 + 31_000, mid: 0.5 },
					{ tokenId: "A", timestampMs: T0 + 61_000, mid: 0.5 },
				],
			},
			marks: { "0x1": { closed: true, tokenPrices: { A: 1, B: 0 } } },
		});
		const partialReport = compareMarketMakerVersions({
			generatedAtIso: new Date(T0 + 3_600_000).toISOString(),
			window: { sinceMs: T0, untilMs: T0 + 3_600_000 },
			v0: v0MissingDigestAndBaseline,
			v1: v1InsufficientSamples,
		});
		expect(partialReport.v1.markout30s.n).toBe(1);
		expect(partialReport.v1.markout30s.missingCount).toBe(1);
		expect(partialReport.v1.markout30s.partial).toBe(true);
		expect(partialReport.v2PromotionGate.unmetPrerequisites).toEqual(
			expect.arrayContaining([
				"v0_planner_digest_missing",
				"v0_baseline_insufficient",
				"v1_markout_30s_partial",
				"v1_markout_60s_partial",
			]),
		);

		// Enforces n >= 30 markout sample floor & P3 improvement vs valid v0 baseline
		const v0Good = baseLaneInput({
			fills: [
				{
					conditionId: "0xaaa",
					tokenId: "A",
					side: "BUY",
					shares: 10,
					price: 0.48,
					timestampMs: T0 + 1_000,
				},
				{
					conditionId: "0xaaa",
					tokenId: "B",
					side: "BUY",
					shares: 10,
					price: 0.49,
					timestampMs: T0 + 2_000,
				},
			],
			marks: { "0xaaa": { closed: true, tokenPrices: { A: 1, B: 0 } } },
			bookMidSamplesByCondition: {
				"0xaaa": [
					{ tokenId: "A", timestampMs: T0 + 31_000, mid: 0.52 },
					{ tokenId: "A", timestampMs: T0 + 61_000, mid: 0.53 },
					{ tokenId: "B", timestampMs: T0 + 32_000, mid: 0.5 },
					{ tokenId: "B", timestampMs: T0 + 62_000, mid: 0.51 },
				],
			},
		});
		const v1CondIds = Array.from(
			{ length: 10 },
			(_, idx) => `0x${String(idx + 1).padStart(3, "0")}`,
		);
		// 2 BUYs per market across 10 markets = 20 BUYs (< 30 sample floor), worse markout & matchRatio
		const v1WorseFills = v1CondIds.flatMap((c) =>
			Array.from({ length: 2 }, () => ({
				conditionId: c,
				tokenId: "A",
				side: "BUY" as const,
				shares: 5,
				price: 0.48,
				timestampMs: T0 + 1_000,
			})),
		);
		const v1Worse = baseLaneInput({
			label: "v1_candidate",
			env: "candidate-a",
			engineVersion: "v1",
			realizedLegCap: false,
			fills: v1WorseFills,
			marks: Object.fromEntries(
				v1CondIds.map((c) => [
					c,
					{ closed: true, tokenPrices: { A: 1, B: 0 } },
				]),
			),
			bookMidSamplesByCondition: Object.fromEntries(
				v1CondIds.map((c) => [
					c,
					[
						{ tokenId: "A", timestampMs: T0 + 31_000, mid: 0.49 },
						{ tokenId: "A", timestampMs: T0 + 61_000, mid: 0.49 },
					],
				]),
			),
		});
		const worseReport = compareMarketMakerVersions({
			generatedAtIso: new Date(T0 + 3_600_000).toISOString(),
			window: { sinceMs: T0, untilMs: T0 + 3_600_000 },
			v0: v0Good,
			v1: v1Worse,
		});
		expect(worseReport.v1.markout30s.n).toBe(20);
		expect(worseReport.v2PromotionGate.unmetPrerequisites).toEqual(
			expect.arrayContaining([
				"v1_markout_30s_n_20_lt_30",
				"v1_markout_60s_n_20_lt_30",
				"v1_not_improved_vs_v0",
			]),
		);
	});

	it("rejects empty-string billingAccountId bypass, ignores config plannerDigest fallback, and maps net-pnl refusal reasons", () => {
		expect(
			parseAlgorithmLaneMetadata(
				{
					algorithms: [
						{
							algorithmId: "poly.market-maker.two-sided",
							effectiveConfig: {
								plannerDigest: "config-should-never-supply-digest",
								config: {
									engineVersion: "v1",
									realizedLegCap: false,
									plannerDigest: "config-inner-should-never-supply-digest",
								},
							},
						},
					],
				},
				{
					billingAccountId: "",
					lokiRankLines: [
						{
							line: JSON.stringify({
								event: "poly.market_maker.rank",
								time: "2026-12-16T01:05:00.000Z",
								billing_account_id: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
								planner_digest: "c411a80489fcf13d13e582a3fdbafce85b7758db",
							}),
						},
					],
				},
			),
		).toEqual({
			engineVersion: "v1",
			plannerDigest: null,
			plannerDigestConflict: false,
			plannerDigestUnavailableReason: null,
			realizedLegCap: false,
		});

		expect(
			extractAlgorithmNetPnlUnavailableReason({
				modes: ["live"],
				settled: { markets: 0, net_pnl_usdc: null },
			}),
		).toBe("no_settled_markets_in_window");
		expect(
			extractAlgorithmNetPnlUnavailableReason({
				modes: ["live"],
				settled: { markets: 3, unknown_fee_fills: 2, net_pnl_usdc: null },
			}),
		).toBe("unknown_fee_fills");
		expect(
			extractAlgorithmNetPnlUnavailableReason({
				modes: ["live"],
				settled: { markets: 3, lookback_complete: false, net_pnl_usdc: null },
			}),
		).toBe("lookback_incomplete");
		expect(
			extractAlgorithmNetPnlUnavailableReason({
				modes: ["live", "paper"],
				settled: { markets: 3, net_pnl_usdc: null },
			}),
		).toBe("mixed_ledger_modes");
	});
});
