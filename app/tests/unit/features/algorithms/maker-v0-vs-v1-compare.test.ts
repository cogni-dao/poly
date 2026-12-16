// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	compareMarketMakerVersions,
	evaluateMakerLaneSnapshot,
	type MakerLaneEvaluationInput,
	reconcileActivityWithLedger,
} from "@/features/algorithms/market-maker/v0-v1-comparison";
import { buildMakerNetPnlKpiPayload } from "../../../../../scripts/quant/bind-algo-net-pnl-kpi";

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
		algoNetPnlUsdc: 1.5,
		algoNetPnlStatus: "available",
		algoNetPnlReason: null,
		...overrides,
	};
}

describe("v0-vs-v1 comparison and markout provenance", () => {
	it("computes matched vs unmatched inventory, RN1 delta, and compares v0 vs v1", () => {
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
			},
		});

		const v1Fills = Array.from({ length: 10 }, (_, idx) => {
			const c = `0x${String(idx + 1).padStart(3, "0")}`;
			return [
				{
					conditionId: c,
					tokenId: "A",
					side: "BUY",
					shares: 10,
					price: 0.47,
					timestampMs: T0 + 1_000,
				},
				{
					conditionId: c,
					tokenId: "B",
					side: "BUY",
					shares: 10,
					price: 0.49,
					timestampMs: T0 + 2_000,
				},
			];
		}).flat();
		const v1Mids = Object.fromEntries(
			Array.from({ length: 10 }, (_, idx) => [
				`0x${String(idx + 1).padStart(3, "0")}`,
				[
					{ tokenId: "A", timestampMs: T0 + 31_000, mid: 0.48 },
					{ tokenId: "A", timestampMs: T0 + 61_000, mid: 0.49 },
					{ tokenId: "B", timestampMs: T0 + 32_000, mid: 0.5 },
					{ tokenId: "B", timestampMs: T0 + 62_000, mid: 0.51 },
				],
			]),
		);
		const v1 = baseLaneInput({
			label: "v1_candidate",
			env: "candidate-a",
			billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
			engineVersion: "v1",
			fills: v1Fills,
			bookMidSamplesByCondition: v1Mids,
			cancel: {
				status: "available",
				n: 40,
				censored: 0,
				p50Ms: 90,
				p95Ms: 350,
			},
			algoNetPnlUsdc: 4.0,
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
		expect(report.v0.markout30s.mean).toBeCloseTo(0, 6);
		expect(report.v0.markout60s.mean).toBeCloseTo(0, 6);

		expect(report.v1.inventory.matchedShareRatio).toBeCloseTo(1, 6);
		expect(report.v1.markout30s.mean).toBeGreaterThan(0);
		expect(report.v1.markout60s.mean).toBeGreaterThan(0);
		expect(report.deltas.cancelP95Ms).toBe(-850);
		expect(report.v2PromotionGate.ready).toBe(true);
		expect(report.v2PromotionGate.unmetPrerequisites).toEqual([]);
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

	it("reconciles Data API /v2/activity fills against ledger legs", () => {
		const fills = [
			{
				conditionId: "0xabc",
				tokenId: "A",
				side: "BUY",
				shares: 5,
				price: 0.48,
				timestampMs: T0 + 1_000,
			},
		];
		const matched = reconcileActivityWithLedger(
			fills,
			T0,
			T0 + 10_000,
			new Set(),
			[
				{
					conditionId: "0xabc",
					tokenId: "A",
					side: "BUY",
					fillsCount: 1,
					shares: 5,
					notionalUsd: 2.4,
					vwap: 0.48,
				},
			],
		);
		expect(matched.status).toBe("matched");
		expect(matched.fillCountDelta).toBe(0);

		const drift = reconcileActivityWithLedger(
			fills,
			T0,
			T0 + 10_000,
			new Set(),
			[],
		);
		expect(drift.status).toBe("drift");
		expect(drift.onlyInActivityConditions).toEqual(["0xabc"]);
	});

	it("builds a schema-valid poly.algorithm-net-pnl@1 KPI binding for goal-dao-profit", () => {
		const payload = buildMakerNetPnlKpiPayload(
			"2aa53f4c-65bd-40af-8b53-b41722e39d4f",
		);
		expect(payload.metricSpec.calculatorId).toBe("poly.algorithm-net-pnl@1");
		expect(payload.kpiBindings).toEqual([
			{
				metricId: "maker-net-pnl-7d",
				comparator: "gte",
				target: { value: 0, unit: "usdc" },
			},
		]);
		expect(
			payload.metricSpec.brief.summary.split(/\s+/).length,
		).toBeLessThanOrEqual(25);
	});
});
