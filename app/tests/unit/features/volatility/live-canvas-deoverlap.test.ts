// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import {
	clusterFillMarkers,
	deoverlapRightLabels,
	isBullishOutcomeAMarker,
} from "@/features/volatility/components/LiveProbabilityCanvas";

describe("deoverlapRightLabels", () => {
	it("returns empty and single-item arrays cleanly inside bounds", () => {
		expect(deoverlapRightLabels([], 26, 192, 15)).toEqual([]);
		const single = deoverlapRightLabels([{ y: 500, labelY: 500 }], 26, 192, 15);
		expect(single[0]?.labelY).toBe(192);
	});

	it("fans out the 6-bracket Tokyo bottom cluster with full gap on desktop (minGap=15)", () => {
		// 94% near top, 5 brackets clustered near 1%–4%
		const minY = 26;
		const maxY = 248;
		const minGap = 15;
		const items = [
			{ id: "9C", y: 39, labelY: 39 },
			{ id: "11C", y: 245, labelY: 245 },
			{ id: "10C", y: 245, labelY: 245 },
			{ id: "7C", y: 251, labelY: 251 },
			{ id: "8C", y: 251, labelY: 251 },
			{ id: "6C", y: 251, labelY: 251 },
		];
		const out = deoverlapRightLabels(items, minY, maxY, minGap);
		expect(out[0]?.id).toBe("9C");
		expect(out[0]?.labelY).toBe(39);
		for (const item of out) {
			expect(item.labelY).toBeGreaterThanOrEqual(minY);
			expect(item.labelY).toBeLessThanOrEqual(maxY);
		}
		for (let i = 1; i < out.length; i++) {
			expect(
				(out[i]?.labelY ?? 0) - (out[i - 1]?.labelY ?? 0),
			).toBeGreaterThanOrEqual(minGap - 1e-6);
		}
	});

	it("fans out the 6-bracket Tokyo bottom cluster on mobile (minGap=13)", () => {
		const minY = 26;
		const maxY = 192;
		const minGap = 13;
		const items = [
			{ id: "9C", y: 31, labelY: 31 },
			{ id: "11C", y: 185, labelY: 185 },
			{ id: "10C", y: 185, labelY: 185 },
			{ id: "7C", y: 190, labelY: 190 },
			{ id: "8C", y: 190, labelY: 190 },
			{ id: "6C", y: 190, labelY: 190 },
		];
		const out = deoverlapRightLabels(items, minY, maxY, minGap);
		for (const item of out) {
			expect(item.labelY).toBeGreaterThanOrEqual(minY);
			expect(item.labelY).toBeLessThanOrEqual(maxY);
		}
		for (let i = 1; i < out.length; i++) {
			expect(
				(out[i]?.labelY ?? 0) - (out[i - 1]?.labelY ?? 0),
			).toBeGreaterThanOrEqual(minGap - 1e-6);
		}
	});

	it("handles top clusters (99%, 99%, 98%) without going below minY", () => {
		const minY = 26;
		const maxY = 192;
		const minGap = 15;
		const out = deoverlapRightLabels(
			[
				{ y: 20, labelY: 20 },
				{ y: 20, labelY: 20 },
				{ y: 22, labelY: 22 },
			],
			minY,
			maxY,
			minGap,
		);
		expect(out.map((i) => i.labelY)).toEqual([26, 41, 56]);
	});

	it("sorts unsorted inputs, clamps single below minY, and distributes overcrowded sets evenly", () => {
		const singleLow = deoverlapRightLabels([{ y: 2, labelY: 2 }], 26, 192, 15);
		expect(singleLow[0]?.labelY).toBe(26);

		const unsorted = deoverlapRightLabels(
			[
				{ id: "bot", y: 190, labelY: 190 },
				{ id: "top", y: 30, labelY: 30 },
				{ id: "mid", y: 190, labelY: 190 },
			],
			26,
			192,
			15,
		);
		expect(unsorted.map((i) => i.id)).toEqual(["top", "bot", "mid"]);
		expect(unsorted.map((i) => i.labelY)).toEqual([30, 177, 192]);

		// Overcrowded: 5 items across 40px span (effective gap = 10px, never stacked at minY)
		const crowded = deoverlapRightLabels(
			[
				{ y: 100, labelY: 100 },
				{ y: 100, labelY: 100 },
				{ y: 100, labelY: 100 },
				{ y: 100, labelY: 100 },
				{ y: 100, labelY: 100 },
			],
			100,
			140,
			20,
		);
		expect(crowded.map((i) => i.labelY)).toEqual([100, 110, 120, 130, 140]);
	});
});

describe("clusterFillMarkers", () => {
	it("collapses overlapping fills within radius and keeps distinct fills separate", () => {
		const markers = [
			{
				id: "f1",
				tsMs: 1_000,
				side: "BUY" as const,
				nativePrice: 0.4,
				chartProbA: 0.4,
				shares: 5,
				kind: "long_entry",
			},
			{
				id: "f2",
				tsMs: 1_002,
				side: "BUY" as const,
				nativePrice: 0.402,
				chartProbA: 0.402,
				shares: 10,
				kind: "long_entry",
			},
			{
				id: "f3",
				tsMs: 1_050,
				side: "SELL" as const,
				nativePrice: 0.55,
				chartProbA: 0.55,
				shares: 5,
				kind: "long_exit",
			},
		];
		const clusters = clusterFillMarkers(
			markers,
			(ts) => ts - 1_000,
			(p) => (1 - p) * 200,
			6,
		);
		expect(clusters).toHaveLength(2);
		expect(clusters[0]?.count).toBe(2);
		expect(clusters[0]?.representative.id).toBe("f2");
		expect(clusters[1]?.count).toBe(1);
		expect(clusters[1]?.representative.id).toBe("f3");
		expect(clusters[0]?.bullishA).toBe(true);
		expect(clusters[1]?.bullishA).toBe(false);
	});

	it("maps outcome-A marker polarity accurately and keeps overlapping opposite legs separate", () => {
		expect(isBullishOutcomeAMarker({ side: "BUY", kind: "long_entry" })).toBe(
			true,
		);
		expect(
			isBullishOutcomeAMarker({ side: "SELL", kind: "opposite_leg_sell" }),
		).toBe(true);
		expect(
			isBullishOutcomeAMarker({ side: "BUY", kind: "opposite_leg_buy" }),
		).toBe(false);
		expect(isBullishOutcomeAMarker({ side: "SELL", kind: "long_exit" })).toBe(
			false,
		);

		const overlapping = [
			{
				id: "yes-buy",
				tsMs: 1_000,
				side: "BUY" as const,
				nativePrice: 0.42,
				chartProbA: 0.42,
				shares: 10,
				kind: "long_entry",
			},
			{
				id: "no-buy",
				tsMs: 1_000,
				side: "BUY" as const,
				nativePrice: 0.58,
				chartProbA: 0.42,
				shares: 10,
				kind: "opposite_leg_buy",
			},
		];
		const clusters = clusterFillMarkers(
			overlapping,
			(ts) => ts - 1_000,
			(p) => (1 - p) * 200,
			10,
		);
		expect(clusters).toHaveLength(2);
		expect(clusters.map((c) => c.bullishA)).toEqual([true, false]);
		expect(clusters.map((c) => c.representative.id)).toEqual([
			"yes-buy",
			"no-buy",
		]);
	});
});
