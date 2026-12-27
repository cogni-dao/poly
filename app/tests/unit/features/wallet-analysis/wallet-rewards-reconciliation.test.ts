// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Unit tests for `wallet-rewards-reconciliation-read` (task.1791071340).
 * Verifies SQL scoping (`mode = 'live'`, tenant/wallet filters), genesis/tail
 * watermark completeness (`synced_from`..`synced_through`), and exact zero-gap
 * accounting without touching `poly.algorithm-net-pnl@1`.
 */

import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import type { AgentGrantTransaction } from "@/features/agent-grants/authorization";
import {
	composeWalletRewardsReconciliation,
	readWalletRewardsReconciliation,
	walletRewardsReconciliationSelect,
} from "@/features/wallet-analysis/server/wallet-rewards-reconciliation-read";

const WALLET = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
const START = new Date("2026-12-20T00:00:00Z");
const END = new Date("2026-12-27T00:00:00Z");
const baseQuery = {
	billingAccountId: "acct-live",
	walletAddress: WALLET,
	windowStart: START,
	windowEnd: END,
	tradingGrossPnlUsdc: -120.5,
	feesUsdc: 2.25,
};

describe("wallet-rewards-reconciliation-read", () => {
	it("emits SQL filtered to billing_account_id, wallet_address, and mode = 'live'", () => {
		const q = walletRewardsReconciliationSelect({
			billingAccountId: "acct-live",
			walletAddress: WALLET,
			windowStart: START,
			windowEnd: END,
			lookbackStart: new Date("2026-11-20T00:00:00Z"),
		});
		const compiled = new PgDialect().sqlToQuery(q);
		expect(compiled.sql).toContain("mode");
		expect(compiled.sql).toContain("'live'");
		expect(compiled.sql).toContain("poly_wallet_rewards_sync_state");
		expect(compiled.sql).toContain("poly_wallet_rewards_payouts");
		expect(compiled.params).toContain("acct-live");
		expect(compiled.params).toContain(WALLET);
	});

	it("fails closed when sync watermark is missing, starts after windowStart, or ends before windowEnd", () => {
		const missing = composeWalletRewardsReconciliation(baseQuery, {
			has_sync_row: false,
			synced_from: null,
			synced_through: null,
			payouts_count: 0,
			rewards_total_atomic: "0",
			rewards_attributed_atomic: "0",
			rewards_unattributed_atomic: "0",
			by_algorithm: [],
		});
		expect(missing.source_complete).toBe(false);
		expect(missing.reconciled_net_usdc).toBeNull();

		const preBackfill = composeWalletRewardsReconciliation(baseQuery, {
			has_sync_row: true,
			synced_from: "2026-12-21T00:00:00Z",
			synced_through: "2026-12-27T01:00:00Z",
			payouts_count: 0,
			rewards_total_atomic: "0",
			rewards_attributed_atomic: "0",
			rewards_unattributed_atomic: "0",
			by_algorithm: [],
		});
		expect(preBackfill.source_complete).toBe(false);
		expect(preBackfill.reconciled_net_usdc).toBeNull();

		const staleTail = composeWalletRewardsReconciliation(baseQuery, {
			has_sync_row: true,
			synced_from: "2026-12-01T00:00:00Z",
			synced_through: "2026-12-26T23:59:59Z",
			payouts_count: 1,
			rewards_total_atomic: "5000000",
			rewards_attributed_atomic: "5000000",
			rewards_unattributed_atomic: "0",
			by_algorithm: [
				{
					algorithm_id: "poly.rewards-maker",
					rewards_atomic: "5000000",
					payouts_count: 1,
				},
			],
		});
		expect(staleTail.source_complete).toBe(false);
		expect(staleTail.reconciled_net_usdc).toBeNull();
	});

	it("returns exact 0 on a covered empty window and zero-gap reconciled net when payouts exist", () => {
		const empty = composeWalletRewardsReconciliation(baseQuery, {
			has_sync_row: true,
			synced_from: "2026-12-01T00:00:00Z",
			synced_through: "2026-12-27T01:00:00Z",
			payouts_count: 0,
			rewards_total_atomic: "0",
			rewards_attributed_atomic: "0",
			rewards_unattributed_atomic: "0",
			by_algorithm: [],
		});
		expect(empty.source_complete).toBe(true);
		expect(empty.rewards_total_usdc).toBe(0);
		expect(empty.unexplained_gap_usdc).toBe(0);
		expect(empty.reconciled_net_usdc).toBe(-122.75);

		const mixed = composeWalletRewardsReconciliation(baseQuery, {
			has_sync_row: true,
			synced_from: "2026-12-01T00:00:00Z",
			synced_through: "2026-12-27T01:00:00Z",
			payouts_count: 3,
			rewards_total_atomic: "389684500",
			rewards_attributed_atomic: "234901600",
			rewards_unattributed_atomic: "154782900",
			by_algorithm: [
				{
					algorithm_id: "poly.rewards-maker",
					rewards_atomic: "234901600",
					payouts_count: 1,
				},
			],
		});
		expect(mixed.source_complete).toBe(true);
		expect(mixed.rewards_attributed_usdc).toBe(234.9016);
		expect(mixed.rewards_unattributed_usdc).toBe(154.7829);
		expect(mixed.rewards_total_usdc).toBe(389.6845);
		expect(mixed.unexplained_gap_usdc).toBe(0);
		expect(mixed.reconciled_net_usdc).toBe(266.9345);
	});

	it("leaves reconciled_net_usdc null when trading P&L inputs are absent and validates query args", async () => {
		const noPnl = composeWalletRewardsReconciliation(
			{ ...baseQuery, tradingGrossPnlUsdc: null },
			{
				has_sync_row: true,
				synced_from: "2026-12-01T00:00:00Z",
				synced_through: "2026-12-27T01:00:00Z",
				payouts_count: 0,
				rewards_total_atomic: "0",
				rewards_attributed_atomic: "0",
				rewards_unattributed_atomic: "0",
				by_algorithm: [],
			},
		);
		expect(noPnl.source_complete).toBe(true);
		expect(noPnl.reconciled_net_usdc).toBeNull();

		const tx = {
			execute: vi.fn(async () => []),
		} as unknown as AgentGrantTransaction;
		await expect(
			readWalletRewardsReconciliation(tx, {
				...baseQuery,
				walletAddress: "bad",
			}),
		).rejects.toThrow(/invalid_wallet/);
		await expect(
			readWalletRewardsReconciliation(tx, {
				...baseQuery,
				windowStart: END,
				windowEnd: START,
			}),
		).rejects.toThrow(/invalid_window/);
	});
});
