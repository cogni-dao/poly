// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.market-delta@1` (story.5027): market-grain |Δ|, follow rate and the
 * validity floor over Data API v2 CLOSED rows. No network: the client is faked.
 */
import type { CalculatorContext } from "@cogni-dao/metrics";
import { describe, expect, it, vi } from "vitest";
import { createMarketDeltaCalculator } from "@/bootstrap/capabilities/market-delta-calculator";
import {
	type ClosedPositionRow,
	MIN_COMPARABLE_MARKETS,
	summarizeMarketDelta,
} from "@/features/wallet-analysis/server/market-delta";

const END = new Date("2026-12-02T00:00:00.000Z");
const ENDED = "2026-11-30T00:00:00.000Z";
const OURS = "0x41a7ec25dc776bc364452c5c5cc936ffc6d5f296";
const TARGET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";

function row(market: string, avg: number, size: number, pnl: number, condition = `0x${market}`): ClosedPositionRow {
	return { condition_id: condition, event_slug: market, end_date: ENDED, avg_price: avg, total_size: size, realized_pnl: pnl, status: "CLOSED" };
}

describe("summarizeMarketDelta", () => {
	it("scores the whole market: target hedge legs count toward the target return", () => {
		// Target: YES 100 @0.5 (+50) and a NO hedge 100 @0.4 (-40) → +10 on 90 = +11.11%.
		// Ours: YES only, 10 @0.5 (+5) → +100%.
		const s = summarizeMarketDelta({
			ours: [row("m1", 0.5, 10, 5)],
			target: [row("m1", 0.5, 100, 50, "0xc1"), row("m1", 0.4, 100, -40, "0xc2")],
			windowEnd: END,
			minComparable: 1,
		});
		expect(s.markets[0]?.targetReturnPct).toBeCloseTo(11.1111, 3);
		expect(s.markets[0]?.ourReturnPct).toBeCloseTo(100);
		expect(s.markets[0]?.signedGapPp).toBeCloseTo(-88.8889, 3);
	});
	it("follow rate counts target markets we never entered", () => {
		const target = Array.from({ length: 4 }, (_, i) => row(`m${i}`, 0.5, 10, 1));
		const s = summarizeMarketDelta({ ours: [row("m0", 0.5, 1, 0.1)], target, windowEnd: END, minComparable: 1 });
		expect(s.targetMarkets).toBe(4);
		expect(s.comparableMarkets).toBe(1);
		expect(s.followRate).toBe(0.25);
	});
	it("excludes markets that have not ended and keeps share/median null below the floor", () => {
		const open = { ...row("m9", 0.5, 10, 1), end_date: "2026-12-05T00:00:00.000Z" };
		const s = summarizeMarketDelta({ ours: [open], target: [open], windowEnd: END });
		expect(s.comparableMarkets).toBe(0);
		expect(s.withinThresholdShare).toBeNull();
		expect(s.medianAbsGapPp).toBeNull();
	});
	it("share within 10pp and median over a valid cohort", () => {
		const n = MIN_COMPARABLE_MARKETS;
		const ours = Array.from({ length: n }, (_, i) => row(`m${i}`, 0.5, 10, 1)); // +20%
		const target = Array.from({ length: n }, (_, i) => row(`m${i}`, 0.5, 10, i < n / 2 ? 1.5 : 4)); // +30% or +80%
		const s = summarizeMarketDelta({ ours, target, windowEnd: END });
		expect(s.withinThresholdShare).toBe(0.5);
		expect(s.medianAbsGapPp).toBeCloseTo(35);
	});
	it("a tighter threshold counts only markets within it", () => {
		const n = MIN_COMPARABLE_MARKETS;
		const ours = Array.from({ length: n }, (_, i) => row(`m${i}`, 0.5, 10, 1)); // +20%
		// Half the markets sit 0.5pp from ours, half sit 5pp away.
		const target = Array.from({ length: n }, (_, i) => row(`m${i}`, 0.5, 10, i < n / 2 ? 1.025 : 1.25));
		expect(summarizeMarketDelta({ ours, target, windowEnd: END, thresholdPp: 1 }).withinThresholdShare).toBe(0.5);
		expect(summarizeMarketDelta({ ours, target, windowEnd: END, thresholdPp: 10 }).withinThresholdShare).toBe(1);
	});
});

describe("summarizeMarketDelta lookback and fees", () => {
	it("keeps an earlier-ended hedge leg in its market but drops markets that finished before the window", () => {
		const start = new Date("2026-11-25T00:00:00.000Z");
		const before = "2026-11-20T00:00:00.000Z";
		const s = summarizeMarketDelta({
			ours: [row("m1", 0.5, 10, 5), { ...row("m0", 0.5, 10, 5), end_date: before }],
			target: [
				row("m1", 0.5, 100, 50, "0xc1"),
				{ ...row("m1", 0.4, 100, -40, "0xc2"), end_date: before },
				{ ...row("m0", 0.5, 10, 5), end_date: before },
			],
			windowStart: start,
			windowEnd: END,
			minComparable: 1,
		});
		expect(s.targetMarkets).toBe(1);
		expect(s.markets[0]?.targetReturnPct).toBeCloseTo(11.1111, 3);
	});
	it("counts an unredeemed resolved loser and ignores a still-open row", () => {
		const loser = { ...row("m1", 0.5, 10, 0), status: "REDEEMABLE", current_price: 0, unrealized_pnl: -5 };
		const open = { ...row("m1", 0.5, 10, 0), status: "OPEN", current_price: 0.4, unrealized_pnl: -1 };
		const s = summarizeMarketDelta({
			ours: [row("m1", 0.5, 10, 5), loser, open],
			target: [row("m1", 0.5, 10, 5)],
			windowEnd: END,
			minComparable: 1,
		});
		// ours: (5 - 5) / (5 + 5) = 0%; the OPEN row is not resolved and is skipped.
		expect(s.markets[0]?.ourReturnPct).toBeCloseTo(0);
		expect(s.markets[0]?.targetReturnPct).toBeCloseTo(100);
	});
	it("adds entry fees to the cost basis", () => {
		const s = summarizeMarketDelta({
			ours: [{ ...row("m1", 0.5, 10, 5), entry_fees_usdc: 5 }],
			target: [row("m1", 0.5, 10, 5)],
			windowEnd: END,
			minComparable: 1,
		});
		expect(s.markets[0]?.ourReturnPct).toBeCloseTo(50);
	});
});

describe("poly.market-delta@1", () => {
	const ctx: CalculatorContext = {
		window: { start: "2026-11-25T00:00:00.000Z", end: END.toISOString() },
		signal: new AbortController().signal,
		budget: { timeoutMs: 20_000, maxSourceCalls: 10, maxRows: 10_000, maxResponseBytes: 1 },
		read: (source) => source(new AbortController().signal, ctx.budget),
	};
	const n = MIN_COMPARABLE_MARKETS;
	const books: Record<string, ClosedPositionRow[]> = {
		[OURS]: Array.from({ length: n }, (_, i) => (row(`m${i}`, 0.5, 10, 1))),
		[TARGET]: Array.from({ length: n * 2 }, (_, i) => (row(`m${i}`, 0.5, 10, 1))),
	};
	const client = {
		listUserPositionsV2InWindow: vi.fn(async (wallet: string, params: { status: "REDEEMABLE" | "CLOSED" }) => ({
			positions: (params.status === "CLOSED" ? books[wallet] : []) as never,
			requestCount: 1,
		})),
	};
	const calc = createMarketDeltaCalculator({ client });

	it("reads both whole books in the window and publishes each output", async () => {
		const base = { wallet: OURS, target: TARGET, days: 7 };
		expect(await calc.compute({ ...base, output: "within_10pp_share" }, ctx)).toMatchObject({ value: 1, unit: "ratio", complete: true });
		expect(await calc.compute({ ...base, output: "within_threshold_share", threshold_pp: 1 }, ctx)).toMatchObject({ value: 1, unit: "ratio", complete: true });
		expect(await calc.compute({ ...base, output: "follow_rate" }, ctx)).toMatchObject({ value: 0.5, complete: true });
		expect(await calc.compute({ ...base, output: "comparable_markets" }, ctx)).toMatchObject({ value: n, unit: "markets" });
		expect(client.listUserPositionsV2InWindow).toHaveBeenCalledWith(TARGET, expect.objectContaining({ status: "CLOSED", start: 1795564800 - 2 * 86_400, end: 1796169600, maxRequests: 30 }));
		expect(client.listUserPositionsV2InWindow).toHaveBeenCalledWith(TARGET, expect.objectContaining({ status: "REDEEMABLE", start: 1795564800 - 30 * 86_400, maxRequests: 20 }));
		// Every output shares one read per wallet and lifecycle.
		expect(client.listUserPositionsV2InWindow).toHaveBeenCalledTimes(4);
	});
	it("maps a blown request budget to an invalid source and rethrows other failures", async () => {
		const fresh = createMarketDeltaCalculator({ client });
		client.listUserPositionsV2InWindow.mockRejectedValueOnce(Object.assign(new Error("budget"), { reason: "request_budget" }));
		expect(await fresh.compute({ wallet: OURS, target: TARGET, days: 7, output: "median_abs_gap_pp" }, ctx)).toMatchObject({ complete: false, reason: "incomplete_or_invalid_source" });
		client.listUserPositionsV2InWindow.mockImplementationOnce(async () => {
			throw new Error("503");
		});
		await expect(fresh.compute({ wallet: OURS, target: TARGET, days: 7, output: "median_abs_gap_pp" }, ctx)).rejects.toThrow("503");
	});
});
