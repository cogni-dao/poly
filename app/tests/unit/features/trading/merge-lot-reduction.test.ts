// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { measureAssignmentRisk } from "@/features/assignment-guards/limits";
import { createAssignmentRiskReader } from "@/features/assignment-guards/reader";
import {
	applyConfirmedMergesFifo,
	HEDGE_LOT_SUM_TOLERANCE,
	type MergeableLot,
	retireMergedLotsFifo,
	type TimedMergeableLot,
} from "@/features/trading/merge-lot-reduction";

const T0 = Date.parse("2026-12-27T09:00:00Z");
const T_10 = Date.parse("2026-12-27T10:00:00Z");
const NIGHT_12 = Date.parse("2026-12-27T12:00:00Z");
const T_14 = Date.parse("2026-12-27T14:00:00Z");
const T_1405 = Date.parse("2026-12-27T14:05:00Z");

describe("merge-lot-reduction pure FIFO & loss semantics (task.1791071372)", () => {
	it("retires full, partial, and multi-lot FIFO oldest-first without mutating inputs", () => {
		const input: readonly MergeableLot[] = [
			{ shares: 10, costUsdc: 4.0 },
			{ shares: 15, costUsdc: 7.5 },
			{ shares: 5, costUsdc: 2.0 },
		];
		const snap = structuredClone(input);
		const res = retireMergedLotsFifo(input, 16);

		expect(input).toEqual(snap);
		expect(res.anomalousCost).toBe(false);
		expect(res.retiredShares).toBeCloseTo(16, 9);
		expect(res.retiredCostUsdc).toBeCloseTo(4.0 + 3.0, 9);
		expect(res.remaining).toEqual([
			{ shares: 9, costUsdc: 4.5 },
			{ shares: 5, costUsdc: 2.0 },
		]);
		expect(HEDGE_LOT_SUM_TOLERANCE).toBe(1e-6);
	});

	it("drops sub-1e-9 dust and preserves extra generic properties", () => {
		interface CustomLot extends MergeableLot {
			readonly tag: string;
		}
		const lots: CustomLot[] = [
			{ shares: 10, costUsdc: 4.5, tag: "first" },
			{ shares: 10, costUsdc: 5.0, tag: "second" },
		];
		const res = retireMergedLotsFifo(lots, 10 - 5e-10);
		expect(res.remaining).toHaveLength(1);
		expect(res.remaining[0]).toMatchObject({ tag: "second", shares: 10 });
		expect(res.retiredShares).toBeCloseTo(10, 9);
	});

	it("clamps over-subtraction and scales expected proceeds proportionally", () => {
		const lotsByToken = new Map<string, TimedMergeableLot[]>([
			[
				"yes",
				[
					{
						shares: 10,
						costUsdc: 4.5,
						atMs: T_10,
						clientOrderId: "y1",
						createdAtMs: T_10,
					},
				],
			],
			[
				"no",
				[
					{
						shares: 12,
						costUsdc: 6.0,
						atMs: T_10,
						clientOrderId: "n1",
						createdAtMs: T_10,
					},
				],
			],
		]);
		const res = applyConfirmedMergesFifo({
			lotsByToken,
			jobs: [
				{
					id: "j1",
					yesPositionId: "yes",
					noPositionId: "no",
					mergeAmountAtomic: "20000000", // 20 sh > 10 open pairs
					expectedUsdcAtomic: "20000000", // $20.00 -> scaled to $10.00 for 10 sh
					confirmedAtMs: T_1405,
				},
			],
			nightSinceMs: NIGHT_12,
		});
		expect(res.exceedsOpenLotsCount).toBe(1);
		expect(res.appliedJobs).toBe(1);
		expect(res.retiredSharesByToken.get("yes")).toBeCloseTo(10, 9);
		expect(res.retiredSharesByToken.get("no")).toBeCloseTo(10, 9);
		expect(res.remainingByToken.get("yes")).toEqual([]);
		expect(res.remainingByToken.get("no")?.map((l) => l.shares)).toEqual([2]);
		// Retired cost = $4.50 + $5.00 = $9.50; scaled proceeds = $10.00 -> -$0.50 profit
		expect(res.totalMergedLossUsd).toBeCloseTo(-0.5, 9);
		expect(res.nightMergedLossUsd).toBeCloseTo(-0.5, 9);
	});

	it("clamps jobLoss >= 0 on anomalous lot cost and skips invalid atomic proceeds", () => {
		const lotsByToken = new Map<string, TimedMergeableLot[]>([
			[
				"yes",
				[
					{
						shares: 10,
						costUsdc: 0,
						atMs: T_10,
						clientOrderId: "y1",
						createdAtMs: T_10,
					},
				],
			],
			[
				"no",
				[
					{
						shares: 10,
						costUsdc: 5.0,
						atMs: T_10,
						clientOrderId: "n1",
						createdAtMs: T_10,
					},
				],
			],
		]);
		const res = applyConfirmedMergesFifo({
			lotsByToken,
			jobs: [
				{
					id: "j-bad-atomic",
					yesPositionId: "yes",
					noPositionId: "no",
					mergeAmountAtomic: "0",
					expectedUsdcAtomic: "10000000",
					confirmedAtMs: T_10,
				},
				{
					id: "j-anom",
					yesPositionId: "yes",
					noPositionId: "no",
					mergeAmountAtomic: "10000000",
					expectedUsdcAtomic: "10000000",
					confirmedAtMs: T_1405,
				},
			],
			nightSinceMs: NIGHT_12,
		});
		expect(res.invalidProceedsCount).toBe(1);
		expect(res.anomalousCostCount).toBe(1);
		// Raw loss would be (0 + 5) - 10 = -5; clamped >= 0 so broken cost cannot mint profit.
		expect(res.totalMergedLossUsd).toBe(0);
		expect(res.nightMergedLossUsd).toBe(0);
	});

	it("matches all 3 worked cross-midnight attribution examples from Rev 2 blueprint", () => {
		// Example 1: profitable pair spanning midnight ($9.00 @ 10Z + $10.40 @ 14Z, merge 20 @ 14:05Z)
		const ex1 = applyConfirmedMergesFifo({
			lotsByToken: new Map([
				[
					"yes",
					[
						{
							shares: 20,
							costUsdc: 9.0,
							atMs: T_10,
							clientOrderId: "y1",
							createdAtMs: T_10,
						},
					],
				],
				[
					"no",
					[
						{
							shares: 20,
							costUsdc: 10.4,
							atMs: T_14,
							clientOrderId: "n1",
							createdAtMs: T_14,
						},
					],
				],
			]),
			jobs: [
				{
					id: "j1",
					yesPositionId: "yes",
					noPositionId: "no",
					mergeAmountAtomic: "20000000",
					expectedUsdcAtomic: "20000000",
					confirmedAtMs: T_1405,
				},
			],
			nightSinceMs: NIGHT_12,
		});
		expect(ex1.totalMergedLossUsd).toBeCloseTo(-0.6, 9);
		expect(ex1.nightMergedLossUsd).toBeCloseTo(-0.6, 9);
		expect(ex1.retiredNightSharesByToken.get("yes") ?? 0).toBe(0);
		expect(ex1.retiredNightSharesByToken.get("no")).toBeCloseTo(20, 9);

		// Example 2: losing pair merged before night_since ($9.00 @ 09Z + $11.40 @ 09:30Z, merge @ 10Z)
		const ex2 = applyConfirmedMergesFifo({
			lotsByToken: new Map([
				[
					"yes",
					[
						{
							shares: 20,
							costUsdc: 9.0,
							atMs: T0,
							clientOrderId: "y1",
							createdAtMs: T0,
						},
					],
				],
				[
					"no",
					[
						{
							shares: 20,
							costUsdc: 11.4,
							atMs: T0 + 1_800_000,
							clientOrderId: "n1",
							createdAtMs: T0 + 1_800_000,
						},
					],
				],
			]),
			jobs: [
				{
					id: "j2",
					yesPositionId: "yes",
					noPositionId: "no",
					mergeAmountAtomic: "20000000",
					expectedUsdcAtomic: "20000000",
					confirmedAtMs: T_10,
				},
			],
			nightSinceMs: NIGHT_12,
		});
		expect(ex2.totalMergedLossUsd).toBeCloseTo(0.4, 9);
		expect(ex2.nightMergedLossUsd).toBe(0);

		// Example 3: partial merge spanning midnight (20 YES @ $0.45 10Z + 30 NO @ $0.52 14Z, merge 20 @ 14:05Z)
		const ex3 = applyConfirmedMergesFifo({
			lotsByToken: new Map([
				[
					"yes",
					[
						{
							shares: 20,
							costUsdc: 9.0,
							atMs: T_10,
							clientOrderId: "y1",
							createdAtMs: T_10,
						},
					],
				],
				[
					"no",
					[
						{
							shares: 30,
							costUsdc: 15.6,
							atMs: T_14,
							clientOrderId: "n1",
							createdAtMs: T_14,
						},
					],
				],
			]),
			jobs: [
				{
					id: "j3",
					yesPositionId: "yes",
					noPositionId: "no",
					mergeAmountAtomic: "20000000",
					expectedUsdcAtomic: "20000000",
					confirmedAtMs: T_1405,
				},
			],
			nightSinceMs: NIGHT_12,
		});
		expect(ex3.totalMergedLossUsd).toBeCloseTo(-0.6, 9);
		expect(ex3.nightMergedLossUsd).toBeCloseTo(-0.6, 9);
		const riskEx3 = measureAssignmentRisk({
			nightStartMs: NIGHT_12,
			total: [
				{
					market_id: "0xaa",
					token_id: "no",
					executed_shares: 10,
					executed_usdc: 5.2,
				},
			],
			night: [
				{
					market_id: "0xaa",
					token_id: "no",
					executed_shares: 10,
					executed_usdc: 5.2,
				},
			],
			marks: [
				{
					conditionId: "0xaa",
					closed: false,
					tokens: [
						{ tokenId: "yes", outcome: "Yes" },
						{ tokenId: "no", outcome: "No" },
					],
					outcomePrices: [0.52, 0.48],
				},
			],
			mergedRealizedLossUsd: ex3.totalMergedLossUsd,
			nightMergedRealizedLossUsd: ex3.nightMergedLossUsd,
		});
		expect(riskEx3.totalLossUsd).toBeCloseTo(-0.2, 9);
		expect(riskEx3.nightLossUsd).toBeCloseTo(-0.2, 9);
		expect(riskEx3.openCostUsd).toBeCloseTo(5.2, 9);
	});

	it("processes multiple confirmed merges in chronological (confirmedAtMs, id) order", () => {
		const res = applyConfirmedMergesFifo({
			lotsByToken: new Map([
				[
					"yes",
					[
						{
							shares: 10,
							costUsdc: 4.0,
							atMs: T0,
							clientOrderId: "y1",
							createdAtMs: T0,
						},
						{
							shares: 10,
							costUsdc: 5.5,
							atMs: T_10,
							clientOrderId: "y2",
							createdAtMs: T_10,
						},
					],
				],
				[
					"no",
					[
						{
							shares: 10,
							costUsdc: 5.0,
							atMs: T0,
							clientOrderId: "n1",
							createdAtMs: T0,
						},
						{
							shares: 10,
							costUsdc: 5.0,
							atMs: T_10,
							clientOrderId: "n2",
							createdAtMs: T_10,
						},
					],
				],
			]),
			jobs: [
				{
					id: "j-later",
					yesPositionId: "yes",
					noPositionId: "no",
					mergeAmountAtomic: "10000000",
					expectedUsdcAtomic: "10000000",
					confirmedAtMs: T_14,
				},
				{
					id: "j-early",
					yesPositionId: "yes",
					noPositionId: "no",
					mergeAmountAtomic: "10000000",
					expectedUsdcAtomic: "10000000",
					confirmedAtMs: T_10,
				},
			],
			nightSinceMs: NIGHT_12,
		});
		// Early merge (10Z): ($4+$5)-$10 = -$1.00 (total only)
		// Later merge (14Z): ($5.50+$5)-$10 = +$0.50 (total + night)
		expect(res.totalMergedLossUsd).toBeCloseTo(-0.5, 9);
		expect(res.nightMergedLossUsd).toBeCloseTo(0.5, 9);
		expect(res.appliedJobs).toBe(2);
	});

	it("forwards signed merged losses in createAssignmentRiskReader and preserves ABSENT_IS_OLD = 0", async () => {
		const baseReader = createAssignmentRiskReader({
			limits: {
				startMs: T0,
				lossBudgetUsd: 100,
				nightLossStopUsd: 50,
				maxOpenCostUsd: 500,
			},
			algorithmId: "poly.market-maker.two-sided",
			exposureWindows: vi.fn(async () => ({ night: [], total: [] })),
			readMarks: vi.fn(async () => []),
			now: () => T_1405,
		});
		expect(await baseReader()).toMatchObject({
			totalLossUsd: 0,
			nightLossUsd: 0,
		});

		const lossReader = createAssignmentRiskReader({
			limits: {
				startMs: T0,
				lossBudgetUsd: 100,
				nightLossStopUsd: 50,
				maxOpenCostUsd: 500,
			},
			algorithmId: "poly.market-maker.two-sided",
			exposureWindows: vi.fn(async () => ({
				night: [],
				total: [],
				merged_realized_loss_usd: -0.6,
				night_merged_realized_loss_usd: 0.4,
			})),
			readMarks: vi.fn(async () => []),
			now: () => T_1405,
		});
		expect(await lossReader()).toMatchObject({
			totalLossUsd: -0.6,
			nightLossUsd: 0.4,
		});
		const nonFinite = measureAssignmentRisk({
			nightStartMs: NIGHT_12,
			night: [],
			total: [],
			marks: [],
			mergedRealizedLossUsd: Number.NaN,
			nightMergedRealizedLossUsd: Number.POSITIVE_INFINITY,
		});
		expect(nonFinite.totalLossUsd).toBe(0);
		expect(nonFinite.nightLossUsd).toBe(0);
	});
});
