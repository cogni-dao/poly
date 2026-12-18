// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `net-pnl-market-rows.test`
 * Purpose: Pin bug.5195 — the KPI aggregate is the sum of its per-market rows, an unknown
 *   market is null never 0, and closed maker groups take P/L, payout, trades and leg P/L
 *   from those rows with a reason when they cannot.
 * Links: work/items/bug.5195, https://poly.cognidao.org/knowledge/net-pnl-market-rows
 */

import type {
	PolyAlgorithmNetPnlMarketRow,
	WalletExecutionMarketGroup,
} from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";

import {
	composeAlgorithmNetPnl,
	type RawAlgorithmNetPnlRow,
	type RawMarketRow,
} from "@/features/wallet-analysis/server/algorithm-net-pnl-read";
import { attachSettledRowsToMarketGroups } from "@/features/wallet-analysis/server/market-exposure-service";

const raw = (
	id: string,
	over: Partial<RawMarketRow> = {},
	buy = 35.55,
	sell = 0,
	settlement = 30,
): RawMarketRow => ({
	condition_id: id,
	resolved_at: "2026-12-18T10:00:00Z",
	fills: 15,
	buy_cost: buy,
	sell_proceeds: sell,
	settlement,
	fees: 0,
	unknown_reason: null,
	tokens: [
		{
			token_id: `${id}-t`,
			buy_shares: 40,
			buy_cost: buy,
			sell_shares: 0,
			sell_proceeds: sell,
			payout: settlement / 40,
			fees: 0,
		},
	],
	...over,
});

function aggregate(rows: RawMarketRow[]): RawAlgorithmNetPnlRow {
	const sum = (k: "buy_cost" | "sell_proceeds" | "settlement" | "fees") =>
		String(rows.reduce((a, r) => a + Number(r[k]), 0));
	return {
		read_at: "2026-12-18T12:00:00Z",
		outcomes_as_of: null,
		modes: ["live"],
		settled_markets: rows.length,
		settled_fills: rows.reduce((a, r) => a + Number(r.fills), 0),
		buy_cost: sum("buy_cost"),
		sell_proceeds: sum("sell_proceeds"),
		settlement: sum("settlement"),
		fees: sum("fees"),
		lookback_complete: true,
		unknown_fee_fills: rows.some((r) => r.unknown_reason === "fee_unknown")
			? 1
			: 0,
		outcome_conflicts: 0,
		lookback_truncated: 0,
		fill_size_unknown: 0,
		net_short_tokens: 0,
		maker_fills: 0,
		recorded_fee_fills: 0,
		open_markets: 0,
		open_cost: "0",
		orders_placed: 0,
		orders_taker: 0,
		orders_unproven: 0,
		market_rows: rows,
		market_rows_total: rows.length,
	} as unknown as RawAlgorithmNetPnlRow;
}

const query = {
	algorithm_id: "poly.market-maker.two-sided",
	window_start: "2026-12-01T00:00:00Z",
	window_end: "2026-12-19T00:00:00Z",
};
const compose = (rows: RawMarketRow[]) =>
	composeAlgorithmNetPnl({
		accountId: "00000000-0000-4000-8000-000000000000",
		query,
		lookbackStart: "2026-11-01T00:00:00.000Z",
		row: aggregate(rows),
	});

describe("SUM_OF_ROWS", () => {
	it("aggregate net equals the sum of row nets; unknown rows are null", () => {
		const out = compose([
			raw("0xa", {}, 35.55, 0, 30),
			raw("0xb", {}, 10, 5, 15.16),
		]);
		const rows = out.markets ?? [];
		expect(rows.map((r) => r.net_pnl_usdc)).toEqual([-5.55, 10.16]);
		const sum = rows.reduce((a, r) => a + (r.net_pnl_usdc ?? 0), 0);
		expect(out.settled.net_pnl_usdc).toBeCloseTo(sum, 6);
		expect(out.settled.fills).toBe(rows.reduce((a, r) => a + r.fills, 0));

		const unknown = compose([
			raw("0xa"),
			raw("0xc", { unknown_reason: "fee_unknown" }),
		]);
		expect(unknown.markets?.[1]?.net_pnl_usdc).toBeNull();
		expect(unknown.markets?.[1]?.tokens[0]?.net_pnl_usdc).toBeNull();
		expect(unknown.settled.net_pnl_usdc).toBeNull();
	});
});

describe("attachSettledRowsToMarketGroups", () => {
	const line = (id: string, gross: number) => ({
		conditionId: id,
		status: "closed",
		ourGrossBuyNotionalUsdc: gross,
		pnlUsd: null,
		makerStats: { fillsCount: 99 },
		participants: [
			{
				side: "our_wallet",
				primary: { tokenId: `${id}-t`, pnlUsdc: 123 },
				hedge: null,
				net: { pnlUsdc: 123 },
			},
		],
	});
	const group = (lines: unknown[], over: object = {}) =>
		({
			status: "closed",
			pnlUsd: null,
			fillsCount: 99,
			lines,
			...over,
		}) as unknown as WalletExecutionMarketGroup;
	const rowOf = (id: string, r: RawMarketRow = raw(id)) => {
		const m = compose([r]).markets?.[0] as PolyAlgorithmNetPnlMarketRow;
		return [id, m] as const;
	};

	it("closed maker group takes P/L, payout, fills and leg P/L from the row", () => {
		const [out] = attachSettledRowsToMarketGroups(
			[group([line("0xa", 35.55)])],
			new Map([rowOf("0xa")]),
			0,
		);
		expect(out?.pnlUsd).toBe(-5.55);
		expect(out?.payoutUsdc).toBe(30);
		expect(out?.fillsCount).toBe(15);
		expect(out?.settledUnknownReason).toBeNull();
		expect(out?.lines[0]?.participants[0]?.primary?.pnlUsdc).toBe(-5.55);
	});

	it("is null with a reason, never 0: no row, ledger gap, unknown row", () => {
		const reasons = (g: WalletExecutionMarketGroup, rows: Map<string, never>) =>
			attachSettledRowsToMarketGroups([g], rows, 0)[0];
		const none = reasons(group([line("0xa", 35.55)]), new Map());
		expect(none?.pnlUsd).toBeNull();
		expect(none?.settledUnknownReason).toBe("awaiting_outcome");
		const gap = attachSettledRowsToMarketGroups(
			[group([line("0xa", 40)])],
			new Map([rowOf("0xa")]),
			0,
		)[0];
		expect(gap?.pnlUsd).toBeNull();
		expect(gap?.settledUnknownReason).toBe("ledger_gap");
		expect(gap?.lines[0]?.participants[0]?.primary?.pnlUsdc).toBeNull();
		const unk = attachSettledRowsToMarketGroups(
			[group([line("0xa", 35.55)])],
			new Map([rowOf("0xa", raw("0xa", { unknown_reason: "net_short" }))]),
			0,
		)[0];
		expect(unk?.pnlUsd).toBeNull();
		expect(unk?.settledUnknownReason).toBe("net_short");
		// Guard fails closed: no observed buy notional is unverified, not trusted.
		const noObserved = group([
			{ ...line("0xa", 0), ourGrossBuyNotionalUsdc: null },
		]);
		const unverified = attachSettledRowsToMarketGroups(
			[noObserved],
			new Map([rowOf("0xa")]),
			0,
		)[0];
		expect(unverified?.pnlUsd).toBeNull();
		expect(unverified?.settledUnknownReason).toBe("unverified");
		// Closed before the read window and no row: outside_window, not awaiting.
		const old = group([line("0xz", 1)], { closedAt: "2026-01-01T00:00:00Z" });
		expect(
			attachSettledRowsToMarketGroups(
				[old],
				new Map(),
				Date.parse("2026-12-01"),
			)[0]?.settledUnknownReason,
		).toBe("outside_window");
	});

	it("leaves live groups alone and flags non-maker closed groups only when P/L is null", () => {
		const live = group([line("0xa", 1)], { status: "live", pnlUsd: 2 });
		const nonMaker = group([{ ...line("0xb", 1), makerStats: null }]);
		const out = attachSettledRowsToMarketGroups([live, nonMaker], new Map(), 0);
		expect(out[0]).toBe(live);
		expect(out[1]?.settledUnknownReason).toBe("not_algorithm_market");
	});
});
