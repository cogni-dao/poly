// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/features/wallet-analysis/market-return-math`
 * Purpose: `computeRealizedPnl` values a resolved leg at its effective payout (bug.5088): a 50-50 split pays 0.5 a share, a winner with payout 1 pays $1, a winner with no payout is never valued at $1.
 * Scope: Pure function tests; no I/O.
 * Side-effects: none
 * Links: work/items/bug.5088
 * @internal
 */

import { describe, expect, it } from "vitest";

import { computeRealizedPnl } from "@/features/wallet-analysis/server/market-return-math";

const base = {
	totalBuyNotional: 50,
	realizedCash: 0,
	currentMarkValue: 40,
	netShares: 100,
} as const;

describe("computeRealizedPnl payout", () => {
	it("values a 50-50 split winner at 0.5 a share", () => {
		const r = computeRealizedPnl({
			...base,
			marketOutcome: "winner",
			payout: 0.5,
		});
		expect(r.pnlUsd).toBe(0); // 100 x 0.5 - 50
		expect(r.redemptionProceeds).toBe(50);
	});

	it("values a winner with payout 1 at $1 a share", () => {
		const r = computeRealizedPnl({
			...base,
			marketOutcome: "winner",
			payout: 1,
		});
		expect(r.pnlUsd).toBe(50);
		expect(r.redemptionProceeds).toBe(100);
	});

	it("values a loser at zero whatever the mark", () => {
		const r = computeRealizedPnl({
			...base,
			marketOutcome: "loser",
			payout: 0,
		});
		expect(r.pnlUsd).toBe(-50);
		expect(r.redemptionProceeds).toBe(0);
	});

	it("never values a winner with no payout at $1: it takes the mark like an unknown row", () => {
		const winnerNoPayout = computeRealizedPnl({
			...base,
			marketOutcome: "winner",
			payout: null,
		});
		const unknown = computeRealizedPnl({
			...base,
			marketOutcome: "unknown",
			payout: null,
		});
		expect(winnerNoPayout.pnlUsd).toBe(-10); // mark 40 - cost 50
		expect(winnerNoPayout.pnlUsd).toBe(unknown.pnlUsd);
		expect(winnerNoPayout.redemptionProceeds).toBe(0);
	});

	it("values an unresolved leg from the mark", () => {
		const r = computeRealizedPnl({
			...base,
			marketOutcome: null,
			payout: null,
		});
		expect(r.pnlUsd).toBe(-10);
	});
});
