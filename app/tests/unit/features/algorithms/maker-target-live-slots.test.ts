// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { marketMakerTargetLiveSlots } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import { marketMakerSlateSize } from "@/features/algorithms/market-maker/runtime/lane/lane";

/**
 * bug.5197: the configure-time open-cost check and the lane must count the same
 * live slots, or the check refuses a policy the lane runs (or the reverse).
 */
describe("marketMakerTargetLiveSlots matches the lane's live slate size", () => {
	it("agrees for every ranked_universe liveSlots x maxMarkets pair", () => {
		for (let liveSlots = 0; liveSlots <= 20; liveSlots++) {
			for (let maxMarkets = 1; maxMarkets <= 20; maxMarkets++) {
				const policy = {
					market: { kind: "ranked_universe" as const, liveSlots, paperSlots: 0 },
					maxMarkets,
				};
				expect(marketMakerTargetLiveSlots(policy)).toBe(
					marketMakerSlateSize(Math.min(liveSlots, maxMarkets), "live"),
				);
			}
		}
	});

	it("agrees for a non-ranked selector", () => {
		for (let maxMarkets = 1; maxMarkets <= 20; maxMarkets++) {
			expect(
				marketMakerTargetLiveSlots({
					market: { kind: "first_live_nba_moneyline" },
					maxMarkets,
				}),
			).toBe(marketMakerSlateSize(maxMarkets, "live"));
		}
	});

	it("never returns 0: liveSlots 0 still runs one slot", () => {
		expect(
			marketMakerTargetLiveSlots({
				market: { kind: "ranked_universe", liveSlots: 0, paperSlots: 0 },
				maxMarkets: 5,
			}),
		).toBe(1);
	});
});
