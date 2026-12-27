// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `scripts/quant/export-live-orders-for-replay.ts` (bug.5351 Step 1).
 */
import { describe, expect, it } from "vitest";
import {
	exportLiveOrdersForReplay,
	type LifecycleOrderInput,
} from "../../../../scripts/quant/export-live-orders-for-replay";

const BASE_ORDER: LifecycleOrderInput = {
	order_id: "ord-1",
	client_order_id: "cli-1",
	condition_id: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
	token_id: "111",
	side: "BUY",
	limit_price: 0.45,
	size_shares: 10,
	ledger_filled_shares: 10,
	placement: "limit",
	status: "filled",
	observed_at: "2026-12-25T10:00:00.000Z",
	algorithm_id: "poly.market-maker.two-sided",
	decision_config_hash: "sha256:decision-ONLY",
	entry_config_hash: "sha256:entry-real",
};

const T0 = Date.parse("2026-12-25T09:50:00.000Z");
const T1 = Date.parse("2026-12-25T10:10:00.000Z");

describe("exportLiveOrdersForReplay", () => {
	it("preserves exact resolved entry_config_hash and bounded planner_digest on clean filled orders", () => {
		const res = exportLiveOrdersForReplay({
			lifecycleOrders: [BASE_ORDER],
			ownTrades: [
				{
					order_id: "ord-1",
					price: 0.45,
					shares: 10,
					fee_usdc: 0,
					order_complete: true,
				},
			],
			entryJournal: [
				{
					condition_id: BASE_ORDER.condition_id,
					algorithm_id: "poly.market-maker.two-sided",
					planner_digest: "pd-hist-1",
					entry_config_hash: "sha256:entry-real",
					valid_from_ms: T0,
					valid_to_ms: T1,
					scope: "window",
				},
			],
			tapeWindows: {
				"111": { start_ms: T0, end_ms: T1 },
			},
		});
		expect(res.summary).toEqual({
			total: 1,
			replayable: 1,
			breakdown: { replayed: 1 },
		});
		expect(res.records[0]).toMatchObject({
			order_id: "ord-1",
			algorithm_id: "poly.market-maker.two-sided",
			planner_digest: "pd-hist-1",
			config_hash: "sha256:entry-real",
			live_filled_shares: 10,
			live_fill_count: 1,
			live_fee_usdc: 0,
			order_class: "rest",
			exclusion_reason: null,
		});
	});

	it("never substitutes decision_config_hash or observation-only/ambiguous planner_digest", () => {
		const res = exportLiveOrdersForReplay({
			lifecycleOrders: [
				{ ...BASE_ORDER, order_id: "ord-decision-only", entry_config_hash: null },
				{ ...BASE_ORDER, order_id: "ord-obs-only" },
				{ ...BASE_ORDER, order_id: "ord-ambig" },
			],
			ownTrades: [],
			entryJournal: [
				{
					condition_id: BASE_ORDER.condition_id,
					algorithm_id: "poly.market-maker.two-sided",
					planner_digest: "pd-current-obs",
					entry_config_hash: "sha256:decision-ONLY",
					valid_from_ms: T0,
					valid_to_ms: T1,
					scope: "observation",
				},
				{
					order_id: "ord-ambig",
					algorithm_id: "poly.market-maker.two-sided",
					planner_digest: "pd-a",
					entry_config_hash: "sha256:entry-real",
					scope: "order",
				},
				{
					order_id: "ord-ambig",
					algorithm_id: "poly.market-maker.two-sided",
					planner_digest: "pd-b",
					entry_config_hash: "sha256:entry-real",
					scope: "order",
				},
			],
		});
		for (const rec of res.records) {
			expect(rec.exclusion_reason).toBe("version_unjournaled");
			expect(rec.config_hash).toBeNull();
			expect(rec.planner_digest).toBeNull();
		}
	});

	it("classifies fill_incomplete, cancel_unanchored, open_at_end, no_tape, and tape_gap honestly", () => {
		const res = exportLiveOrdersForReplay({
			lifecycleOrders: [
				{ ...BASE_ORDER, order_id: "ord-inc", ledger_filled_shares: 10 },
				{
					...BASE_ORDER,
					order_id: "ord-canc",
					status: "canceled",
					ledger_filled_shares: 0,
				},
				{
					...BASE_ORDER,
					order_id: "ord-open",
					status: "open",
					ledger_filled_shares: 0,
				},
				{
					...BASE_ORDER,
					order_id: "ord-notape",
					token_id: "999",
					ledger_filled_shares: 0,
				},
				{
					...BASE_ORDER,
					order_id: "ord-gap",
					ledger_filled_shares: 0,
				},
				{
					...BASE_ORDER,
					order_id: "ord-canc-ok",
					status: "canceled",
					ledger_filled_shares: 0,
				},
			],
			ownTrades: [
				{
					order_id: "ord-inc",
					price: 0.45,
					shares: 5,
					fee_usdc: 0,
					order_complete: false,
				},
			],
			entryJournal: [
				{
					condition_id: BASE_ORDER.condition_id,
					algorithm_id: "poly.market-maker.two-sided",
					planner_digest: "pd-1",
					entry_config_hash: "sha256:entry-real",
					valid_from_ms: T0,
					valid_to_ms: T1,
				},
			],
			cancelAnchors: [
				{ order_id: "ord-canc-ok", cancel_ms: T0 + 605_000 },
			],
			tapeWindows: {
				"111": {
					start_ms: T0,
					end_ms: T1,
					gap_windows: [[T0 + 610_000, T0 + 620_000]],
				},
			},
		});
		const byId = new Map(res.records.map((r) => [r.order_id, r]));
		expect(byId.get("ord-inc")?.exclusion_reason).toBe("fill_incomplete");
		expect(byId.get("ord-inc")?.live_filled_shares).toBeNull();
		expect(byId.get("ord-canc")?.exclusion_reason).toBe("cancel_unanchored");
		expect(byId.get("ord-open")?.exclusion_reason).toBe("open_at_end");
		expect(byId.get("ord-notape")?.exclusion_reason).toBe("no_tape");
		expect(byId.get("ord-gap")?.exclusion_reason).toBe("tape_gap");
		expect(byId.get("ord-canc-ok")?.exclusion_reason).toBeNull();
		expect(byId.get("ord-canc-ok")?.cancel_ms).toBe(T0 + 605_000);
	});
});
