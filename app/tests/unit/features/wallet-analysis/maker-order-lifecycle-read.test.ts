// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * `poly.account.maker-order-lifecycle.v1` (task.1791071199): the pure parts of the read: cursor,
 * window, share size and row shaping. No database.
 */
import { describe, expect, it } from "vitest";
import {
	decodeMakerOrderLifecycleCursor,
	encodeMakerOrderLifecycleCursor,
	isoTimestampOrNull,
	isValidEntryConfigHash,
	isValidPlannerDigest,
	type OrderDbRow,
	resolveMakerOrderLifecycleWindow,
	resolvePlannerDigestsForPage,
	shapeMakerOrderLifecycleRow,
	shareSizeOf,
} from "@/features/wallet-analysis/server/maker-order-lifecycle-read";

const CONDITION = `0x${"ab".repeat(32)}`;

const row = (over: Partial<OrderDbRow> = {}): OrderDbRow => ({
	order_id: "o1",
	client_order_id: "c1",
	market_id: `prediction-market:polymarket:${CONDITION.toUpperCase().replace("0X", "0x")}`,
	attr_condition_id: null,
	token_id: "123",
	side: "SELL",
	placement: "limit",
	quote_level: "3",
	size_usdc: "5",
	limit_price: "0.25",
	ledger_shares: "7.5",
	status: "partial",
	observed_at: "2026-12-21T10:00:00.000Z",
	updated_at: new Date("2026-12-21T10:05:00.000Z"),
	algorithm_id: "poly.market-maker.two-sided",
	algorithm_version_id: "v@abc",
	config_hash: "h1",
	...over,
});

describe("cursor", () => {
	it("round-trips and rejects malformed input", () => {
		const raw = encodeMakerOrderLifecycleCursor({
			observedAtMs: 1_000,
			orderId: "o",
		});
		expect(decodeMakerOrderLifecycleCursor(raw)).toEqual({
			observedAtMs: 1_000,
			orderId: "o",
		});
		expect(decodeMakerOrderLifecycleCursor("nope")).toBeNull();
		expect(
			decodeMakerOrderLifecycleCursor(
				Buffer.from(JSON.stringify([1, 2, 3])).toString("base64url"),
			),
		).toBeNull();
	});
});

describe("window", () => {
	it("defaults until to now and caps it at since plus 7 days", () => {
		const since = "2026-12-01T00:00:00.000Z";
		const sinceMs = Date.parse(since);
		expect(
			resolveMakerOrderLifecycleWindow({ since }, sinceMs + 3_600_000).untilMs,
		).toBe(sinceMs + 3_600_000);
		expect(
			resolveMakerOrderLifecycleWindow({ since }, sinceMs + 30 * 86_400_000)
				.untilMs,
		).toBe(sinceMs + 7 * 86_400_000);
	});
});

describe("shareSizeOf", () => {
	it("is size_usdc over limit_price, null unless both are stored and the price is positive", () => {
		expect(shareSizeOf("5", "0.25")).toBe(20);
		expect(shareSizeOf(null, "0.25")).toBeNull();
		expect(shareSizeOf("5", null)).toBeNull();
		expect(shareSizeOf("5", "0")).toBeNull();
		expect(shareSizeOf("x", "0.25")).toBeNull();
	});
});

describe("shapeMakerOrderLifecycleRow", () => {
	it("shapes a stored row", () => {
		const shaped = shapeMakerOrderLifecycleRow(row());
		expect(shaped).toMatchObject({
			order_id: "o1",
			condition_id: CONDITION,
			side: "SELL",
			limit_price: 0.25,
			size_shares: 20,
			ledger_filled_shares: 7.5,
			placement: "limit",
			quote_level: 3,
			observed_at: "2026-12-21T10:00:00.000Z",
			updated_at: "2026-12-21T10:05:00.000Z",
			decision_config_hash: "h1",
		});
	});

	it("keeps unknown as null, never a default", () => {
		const shaped = shapeMakerOrderLifecycleRow(
			row({
				side: null,
				quote_level: null,
				size_usdc: null,
				ledger_shares: null,
				placement: null,
				market_id: "not-a-condition",
			}),
		);
		expect(shaped.side).toBeNull();
		expect(shaped.quote_level).toBeNull();
		expect(shaped.size_shares).toBeNull();
		expect(shaped.ledger_filled_shares).toBeNull();
		expect(shaped.placement).toBeNull();
		expect(shaped.condition_id).toBeNull();
	});

	it("prefers the attribute condition id and rejects a non-integer level", () => {
		const shaped = shapeMakerOrderLifecycleRow(
			row({ attr_condition_id: CONDITION, quote_level: "1.5" }),
		);
		expect(shaped.condition_id).toBe(CONDITION);
		expect(shaped.quote_level).toBeNull();
	});

	it("validates entry_config_hash, per-algorithm planner_digest, and cancel_ack_at", () => {
		const validEntry = `sha256:${"a".repeat(64)}`;
		const mmDigest = "1".repeat(40);
		const rmDigest = `sha256:${"2".repeat(64)}`;
		expect(isValidEntryConfigHash(validEntry)).toBe(true);
		expect(isValidEntryConfigHash("sha256:short")).toBe(false);
		expect(isValidPlannerDigest(mmDigest, "poly.market-maker.two-sided")).toBe(
			true,
		);
		expect(isValidPlannerDigest(rmDigest, "poly.market-maker.two-sided")).toBe(
			false,
		);
		expect(isValidPlannerDigest(rmDigest, "poly.rewards-maker")).toBe(true);
		expect(isValidPlannerDigest(mmDigest, "poly.rewards-maker")).toBe(false);
		expect(isValidPlannerDigest(mmDigest, "poly.other.algo")).toBe(true);
		expect(isValidPlannerDigest(rmDigest, "poly.other.algo")).toBe(true);
		expect(isoTimestampOrNull("not-a-date")).toBeNull();
		expect(isoTimestampOrNull("2026-12-25T10:00:00Z")).toBe(
			"2026-12-25T10:00:00.000Z",
		);

		const shaped = shapeMakerOrderLifecycleRow(
			row({
				entry_config_hash: validEntry,
				attr_planner_digest: mmDigest,
				cancel_ack_at: "2026-12-21T10:00:02.000Z",
			}),
		);
		expect(shaped.entry_config_hash).toBe(validEntry);
		expect(shaped.planner_digest).toBe(mmDigest);
		expect(shaped.cancel_ack_at).toBe("2026-12-21T10:00:02.000Z");

		const invalid = shapeMakerOrderLifecycleRow(
			row({
				entry_config_hash: "bad",
				attr_planner_digest: rmDigest,
				cancel_ack_at: "invalid",
			}),
		);
		expect(invalid.entry_config_hash).toBeNull();
		expect(invalid.planner_digest).toBeNull();
		expect(invalid.cancel_ack_at).toBeNull();
	});
});

describe("resolvePlannerDigestsForPage", () => {
	const ALGO = "poly.market-maker.two-sided";
	const D1 = "a".repeat(40);
	const D2 = "b".repeat(40);
	const T0 = "2026-12-25T10:00:00.000Z";
	const T_PREV = "2026-12-25T09:59:00.000Z";
	const T_FUTURE = "2026-12-25T10:01:00.000Z";

	it("handles direct lookup, conflict, ambiguity, and session-scoped causal fallback", () => {
		const rows: OrderDbRow[] = [
			row({ order_id: "o-primary", correlation_id: "s1:1", observed_at: T0 }),
			row({
				order_id: "o-conflict",
				correlation_id: "s1:2",
				attr_planner_digest: D2,
				observed_at: T0,
			}),
			row({ order_id: "o-ambig", correlation_id: "s1:3", observed_at: T0 }),
			row({ order_id: "o-fallback", correlation_id: "s2:9", observed_at: T0 }),
			row({
				order_id: "o-cross-session",
				correlation_id: "s3:9",
				observed_at: T0,
			}),
			row({
				order_id: "o-future-only",
				correlation_id: "s4:9",
				observed_at: T0,
			}),
			row({
				order_id: "o-ambig-session",
				correlation_id: "s5:9",
				observed_at: T0,
			}),
		];
		const marketId = rows[0]?.market_id ?? "";
		const map = resolvePlannerDigestsForPage({
			rows,
			algorithmId: ALGO,
			primaryRows: [
				{
					correlation_id: "s1:1",
					mode: "live",
					algorithm_id: ALGO,
					planner_digest: D1,
				},
				{
					correlation_id: "s1:2",
					mode: "live",
					algorithm_id: ALGO,
					planner_digest: D1,
				},
				{
					correlation_id: "s1:3",
					mode: "live",
					algorithm_id: ALGO,
					planner_digest: D1,
				},
				{
					correlation_id: "s1:3",
					mode: "live",
					algorithm_id: ALGO,
					planner_digest: D2,
				},
			],
			fallbackRows: [
				{
					decided_at: T_PREV,
					mode: "live",
					algorithm_id: ALGO,
					algorithm_version_id: "v@abc",
					assignment_id: null,
					correlation_id: "s2:1",
					session_id: "s2",
					market_id: marketId,
					planner_digest: D1,
				},
				{
					decided_at: T_FUTURE,
					mode: "live",
					algorithm_id: ALGO,
					algorithm_version_id: "v@abc",
					assignment_id: null,
					correlation_id: "s4:1",
					session_id: "s4",
					market_id: marketId,
					planner_digest: D1,
				},
				{
					decided_at: T_PREV,
					mode: "live",
					algorithm_id: ALGO,
					algorithm_version_id: "v@abc",
					assignment_id: null,
					correlation_id: "s5:1",
					session_id: "s5",
					market_id: marketId,
					planner_digest: D1,
				},
				{
					decided_at: T_PREV,
					mode: "live",
					algorithm_id: ALGO,
					algorithm_version_id: "v@abc",
					assignment_id: null,
					correlation_id: "s5:2",
					session_id: "s5",
					market_id: marketId,
					planner_digest: D2,
				},
			],
		});
		expect(map.get("o-primary")).toBe(D1);
		expect(map.get("o-conflict")).toBeNull();
		expect(map.get("o-ambig")).toBeNull();
		expect(map.get("o-fallback")).toBe(D1);
		expect(map.get("o-cross-session")).toBeNull();
		expect(map.get("o-future-only")).toBeNull();
		expect(map.get("o-ambig-session")).toBeNull();
	});
});
