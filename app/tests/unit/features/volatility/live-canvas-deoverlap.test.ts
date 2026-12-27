// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it } from "vitest";
import { deoverlapRightLabels } from "@/features/volatility/components/LiveProbabilityCanvas";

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
