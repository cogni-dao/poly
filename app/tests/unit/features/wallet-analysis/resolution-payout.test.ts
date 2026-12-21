// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/features/wallet-analysis/resolution-payout`
 * Purpose: The wallet-analysis resolution builder carries each outcome row's effective payout into the wallet-metrics input (bug.5088), so a recorded 50-50 split is valued at 0.5 a share and a builder that forgets the column fails here.
 * Scope: Unit; a fake db chain, no Postgres.
 * Side-effects: none
 * Links: work/items/bug.5088
 * @vitest-environment node
 */

import { computeWalletMetrics } from "@cogni/poly-market-provider/analysis";
import { describe, expect, it } from "vitest";

import { readResolutionsForConditions } from "@/features/wallet-analysis/server/wallet-analysis-service";

type OutcomeRow = {
	conditionId: string;
	tokenId: string;
	outcome: string;
	payout: string | null;
};

/** `db.select(...).from(...).where(...)` resolving to the given rows. */
function fakeDb(rows: OutcomeRow[]) {
	const chain = {
		from: () => chain,
		where: () => Promise.resolve(rows),
	};
	return { select: () => chain } as never;
}

describe("readResolutionsForConditions payout", () => {
	it("carries the effective payout: a recorded 0.5 split stays 0.5, a NULL-payout winner is 1, a loser 0", async () => {
		const out = await readResolutionsForConditions(
			fakeDb([
				{
					conditionId: "c-split",
					tokenId: "a",
					outcome: "winner",
					payout: "0.5",
				},
				{
					conditionId: "c-split",
					tokenId: "b",
					outcome: "winner",
					payout: "0.5",
				},
				{
					conditionId: "c-plain",
					tokenId: "x",
					outcome: "winner",
					payout: null,
				},
				{
					conditionId: "c-plain",
					tokenId: "y",
					outcome: "loser",
					payout: null,
				},
			]),
			["c-split", "c-plain"],
		);
		expect(out.get("c-split")?.closed).toBe(true);
		expect(out.get("c-split")?.tokens).toEqual([
			{ token_id: "a", winner: true, payout: 0.5 },
			{ token_id: "b", winner: true, payout: 0.5 },
		]);
		expect(out.get("c-plain")?.tokens).toEqual([
			{ token_id: "x", winner: true, payout: 1 },
			{ token_id: "y", winner: false, payout: 0 },
		]);
	});

	it("values a split winner at 0.5 a share through the metrics math", async () => {
		const resolutions = await readResolutionsForConditions(
			fakeDb([
				{
					conditionId: "c-split",
					tokenId: "a",
					outcome: "winner",
					payout: "0.5",
				},
			]),
			["c-split"],
		);
		const metrics = computeWalletMetrics(
			[
				{
					side: "BUY",
					asset: "a",
					conditionId: "c-split",
					size: 100,
					price: 0.5,
					timestamp: 1_776_556_000,
				},
			],
			resolutions,
			{ nowSec: 1_776_556_800, minResolvedForMetrics: 1 },
		);
		expect(metrics.realizedPnlUsdc).toBe(0); // 100 x 0.5 - 50, not +50
	});

	it("leaves an unknown row open with no payout carried into the metrics", async () => {
		const out = await readResolutionsForConditions(
			fakeDb([
				{
					conditionId: "c-open",
					tokenId: "a",
					outcome: "unknown",
					payout: null,
				},
			]),
			["c-open"],
		);
		expect(out.get("c-open")?.closed).toBe(false);
	});
});
