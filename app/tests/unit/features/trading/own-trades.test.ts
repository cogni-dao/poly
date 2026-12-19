// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit: own-trades recording rule (all-or-none, marker, attempt cap) and the
 * `poly.account.own-trades.v1` read bounds (task.1791071157).
 */

import type { OwnOrderTrade } from "@cogni/poly-market-provider";
import {
	POLY_OWN_TRADES_MAX_LIMIT,
	polyAccountReadOwnTradesOperation,
} from "@cogni/poly-node-contracts";
import { parseUnits } from "viem";
import { describe, expect, it } from "vitest";
import {
	normalizeOwnTradeConditionId,
	OWN_TRADES_MAX_ATTEMPTS,
	ownTradesRevisitNeeded,
	planOwnTrades,
} from "@/features/trading/own-trades-recording";
import { classifyOwnTradesError } from "@/features/capability-plane/own-trades-handler";
import {
	decodeOwnTradesCursor,
	encodeOwnTradesCursor,
	InvalidOwnTradesCursorError,
	resolveOwnTradesWindow,
} from "@/features/wallet-analysis/server/own-trades-read";

const toScaled = (value: number | string) => parseUnits(String(value), 8);

const trade = (overrides: Partial<OwnOrderTrade> = {}): OwnOrderTrade => ({
	tradeId: "t1",
	tokenId: "tok",
	side: "BUY",
	price: 0.42,
	shares: 5,
	role: "maker",
	feeRateBps: 0,
	matchTime: "2026-12-18T10:00:00.000Z",
	txHash: "0xabc",
	...overrides,
});

const plan = (
	over: Partial<Parameters<typeof planOwnTrades>[0]> = {},
): ReturnType<typeof planOwnTrades> =>
	planOwnTrades({
		mode: "live",
		trades: [trade(), trade({ tradeId: "t2", shares: 2.5 })],
		targetShares: "7.50000000",
		attributes: {},
		postOnly: true,
		ledgerFeesUsdc: "0",
		toScaled,
		...over,
	});

describe("planOwnTrades", () => {
	it("records every trade when the shares sum equals the target", () => {
		const out = plan();
		expect(out.action).toBe("record");
		if (out.action !== "record") return;
		expect(out.rows.map((r) => r.venueTradeId)).toEqual(["t1", "t2"]);
		expect(out.attributes).toEqual({
			own_trades_recorded_shares: "7.50000000",
			own_trades_attempts: 0,
		});
		// A proven post-only maker order with ledger fee 0 is the only zero fee.
		expect(out.rows.every((r) => r.feeUsdc === "0")).toBe(true);
	});

	it("keeps an unknown fee null unless the order is a proven post-only maker", () => {
		for (const over of [
			{ postOnly: false },
			{ ledgerFeesUsdc: null },
			{ ledgerFeesUsdc: "0.01" },
			{ trades: [trade(), trade({ tradeId: "t2", shares: 2.5, role: "taker" })] },
		]) {
			const out = plan(over);
			expect(out.action).toBe("record");
			if (out.action === "record")
				expect(out.rows.every((r) => r.feeUsdc === null)).toBe(true);
		}
	});

	it("stores none when the sum differs from the target (all-or-none)", () => {
		const out = plan({ targetShares: "8" });
		expect(out).toEqual({
			action: "mismatch",
			attributes: { own_trades_attempts: 1 },
		});
	});

	it("stores none when any trade is unusable", () => {
		expect(plan({ trades: [trade(), trade({ tradeId: "t2", shares: 2.5, matchTime: null })] }).action).toBe("mismatch");
		expect(plan({ trades: [trade(), trade({ shares: 2.5 })] }).action).toBe("mismatch");
		expect(plan({ trades: [] }).action).toBe("mismatch");
	});

	it("skips when trades are absent, the mode is paper, or the target is zero", () => {
		expect(plan({ trades: undefined })).toEqual({ action: "skip" });
		expect(plan({ mode: "paper" })).toEqual({ action: "skip" });
		expect(plan({ targetShares: null })).toEqual({ action: "skip" });
		expect(plan({ targetShares: "0" })).toEqual({ action: "skip" });
	});

	it("skips when the marker already equals the target, even for an unchanged fill", () => {
		expect(
			plan({ attributes: { own_trades_recorded_shares: "7.50000000" } }),
		).toEqual({ action: "skip" });
		// A marker for fewer shares revisits.
		expect(
			plan({ attributes: { own_trades_recorded_shares: "5.00000000" } }).action,
		).toBe("record");
	});

	it("counts failed attempts and stops at the cap", () => {
		const second = plan({ targetShares: "8", attributes: { own_trades_attempts: 1 } });
		expect(second).toEqual({
			action: "mismatch",
			attributes: { own_trades_attempts: 2 },
		});
		const capped = plan({
			targetShares: "8",
			attributes: { own_trades_attempts: OWN_TRADES_MAX_ATTEMPTS },
		});
		expect(capped).toEqual({ action: "skip" });
		// The cap also stops a would-be good write: the row is no longer revisited.
		expect(
			plan({ attributes: { own_trades_attempts: OWN_TRADES_MAX_ATTEMPTS } }),
		).toEqual({ action: "skip" });
	});
});

describe("normalizeOwnTradeConditionId", () => {
	const hex = `0x${"ab".repeat(32)}`;

	it("strips the ledger and poly prefixes and lowercases", () => {
		expect(normalizeOwnTradeConditionId(`prediction-market:polymarket:${hex}`)).toBe(hex);
		expect(normalizeOwnTradeConditionId(`poly:${hex}`)).toBe(hex);
		expect(normalizeOwnTradeConditionId(hex.toUpperCase().replace("0X", "0x"))).toBe(hex);
		expect(
			normalizeOwnTradeConditionId(`prediction-market:polymarket:${hex.toUpperCase().replace("0X", "0x")}`),
		).toBe(hex);
		expect(normalizeOwnTradeConditionId(hex)).toBe(hex);
	});

	it("stores null for anything that is not 0x plus 64 hex digits", () => {
		expect(normalizeOwnTradeConditionId(null)).toBeNull();
		expect(normalizeOwnTradeConditionId(undefined)).toBeNull();
		expect(normalizeOwnTradeConditionId("")).toBeNull();
		expect(normalizeOwnTradeConditionId("prediction-market:polymarket:")).toBeNull();
		expect(normalizeOwnTradeConditionId(`0x${"ab".repeat(31)}`)).toBeNull();
		expect(normalizeOwnTradeConditionId(`0x${"zz".repeat(32)}`)).toBeNull();
		expect(normalizeOwnTradeConditionId(`kalshi:${hex}`)).toBeNull();
		expect(normalizeOwnTradeConditionId(`poly:prediction-market:polymarket:${hex}`)).toBeNull();
	});
});

describe("ownTradesRevisitNeeded", () => {
	it("revisits an unmarked or differing row and stops at the cap", () => {
		expect(ownTradesRevisitNeeded({}, 7.5)).toBe(true);
		expect(ownTradesRevisitNeeded({ own_trades_recorded_shares: "5.00000000" }, 7.5)).toBe(true);
		expect(ownTradesRevisitNeeded({ own_trades_recorded_shares: "7.50000000" }, 7.5)).toBe(false);
		expect(ownTradesRevisitNeeded({ own_trades_attempts: OWN_TRADES_MAX_ATTEMPTS }, 7.5)).toBe(false);
	});
});

describe("poly.account.own-trades.v1 bounds", () => {
	const account = "9d6b6c9e-6a3b-4b36-8a2e-2f6f9c7d1a01";
	const base = {
		billing_account_id: account,
		since: "2026-12-10T00:00:00.000Z",
		until: "2026-12-17T00:00:00.000Z",
	};
	const parse = (extra: Record<string, unknown>) =>
		polyAccountReadOwnTradesOperation.input.safeParse({ ...base, ...extra });

	it("accepts a 7-day window and defaults the limit", () => {
		const out = parse({});
		expect(out.success).toBe(true);
		if (out.success) expect(out.data.limit).toBe(100);
	});

	it("rejects a longer window, an inverted window, a missing since and a large limit", () => {
		expect(parse({ until: "2026-12-17T00:00:01.000Z" }).success).toBe(false);
		expect(parse({ since: "2026-12-18T00:00:00.000Z" }).success).toBe(false);
		expect(
			polyAccountReadOwnTradesOperation.input.safeParse({
				billing_account_id: account,
			}).success,
		).toBe(false);
		expect(parse({ limit: String(POLY_OWN_TRADES_MAX_LIMIT + 1) }).success).toBe(false);
		expect(parse({ limit: "0" }).success).toBe(false);
		expect(parse({ limit: String(POLY_OWN_TRADES_MAX_LIMIT) }).success).toBe(true);
	});

	it("caps a defaulted `until` at since plus seven days", () => {
		const sinceMs = Date.parse("2026-12-01T00:00:00.000Z");
		const w = resolveOwnTradesWindow(
			{ since: "2026-12-01T00:00:00.000Z" },
			Date.parse("2026-12-18T00:00:00.000Z"),
		);
		expect(w.untilMs - sinceMs).toBe(7 * 86_400_000);
		const recent = resolveOwnTradesWindow(
			{ since: "2026-12-17T00:00:00.000Z" },
			Date.parse("2026-12-18T00:00:00.000Z"),
		);
		expect(recent.untilMs).toBe(Date.parse("2026-12-18T00:00:00.000Z"));
	});

	it("renders a bad cursor as invalid input, not a failure", () => {
		expect(classifyOwnTradesError(new InvalidOwnTradesCursorError())).toBe("invalid_input");
		expect(classifyOwnTradesError(new Error("boom"))).toBeUndefined();
	});

	it("round-trips the cursor and rejects garbage", () => {
		const cursor = { matchTimeMs: 1_797_000_000_123, tradeId: "t9", orderId: "0xo" };
		expect(decodeOwnTradesCursor(encodeOwnTradesCursor(cursor))).toEqual(cursor);
		expect(decodeOwnTradesCursor("not-a-cursor")).toBeNull();
		expect(decodeOwnTradesCursor(Buffer.from("[1]").toString("base64url"))).toBeNull();
	});
});
