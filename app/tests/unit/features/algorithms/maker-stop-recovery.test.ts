// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { recoverMakerOrders } from "@/features/algorithms/market-maker/runtime/maker-stop-recovery";
import type { OrderLedger } from "@/features/trading";

const CONDITION = `0x${"a".repeat(64)}`;
const marker = {
	billingAccountId: "account",
	mode: "live" as const,
	conditionId: CONDITION,
	tokenId: "token",
	orderId: "venue",
	clientOrderId: "client",
	matchedShares: 5,
	limitPrice: 0.7,
	firstPositiveAtMs: 1000,
	latestMatchedIncreaseAtMs: 2000,
};

function setup(shares: number, hint: number | null = 5) {
	const updateStatus = vi.fn(async () => {});
	const args = {
		ledger: {
			listMakerRecoveryPage: vi.fn(async () => [
				{
					billing_account_id: "account",
					client_order_id: "client",
					order_id: "venue",
					status: "canceled",
					mode: "live",
					created_at: new Date(1000),
					updated_at: new Date(2000),
					attributes: {
						condition_id: CONDITION,
						token_id: "token",
						fill_accounting_pending: marker,
						maker_cancel_ack: {
							source: "venue_cancel_ack",
							billing_account_id: "account",
							mode: "live",
							order_id: "venue",
							observed_at: "2026-12-16T00:00:00Z",
						},
					},
				},
			]),
			updateStatus,
		} as unknown as OrderLedger,
		billingAccountId: "account",
		mode: "live" as const,
		cancel: vi.fn(),
		report: vi.fn(),
		read:
			hint === null
				? vi.fn().mockResolvedValue({ status: "not_found" })
				: vi.fn().mockRejectedValue(
						Object.assign(new Error("delayed tape"), {
							name: "FillAccountingPendingError",
							code: "fill_accounting_pending",
							orderId: "venue",
							matchedShares: hint,
							limitPrice: 0.7,
						}),
					),
		listOpenOrders: vi.fn(async () => []),
		readTrades: vi.fn(async () => ({
			orderId: "venue",
			filledShares: shares,
			filledUsdc: shares * 0.6,
			fillPrice: shares ? 0.6 : null,
			tradeIds: shares ? ["trade"] : [],
		})),
	};
	return { args, updateStatus };
}

describe("maker stop delayed fill recovery", () => {
	it.each([0, 2, 6])(
		"retains ownership with %s indexed shares against a five-share match",
		async (shares) => {
			const h = setup(shares);
			expect(await recoverMakerOrders(h.args)).toBe(false);
			const updates = h.updateStatus.mock.calls as unknown as Array<
				[Record<string, unknown>]
			>;
			expect(updates.some(([update]) => update.status === "filled")).toBe(
				false,
			);
			expect(
				updates.some(
					([update]) => update.fill_accounting_resolution !== undefined,
				),
			).toBe(false);
			if (shares > 0)
				expect(updates.at(-1)?.[0]).toMatchObject({
					status: "canceled",
					total_shares: shares,
					fill_accounting_pending: {
						matchedShares: Math.max(shares, 5),
						firstPositiveAtMs: 1000,
					},
				});
		},
	);
	it("clears a marker only after exact quantity and complete tape agree", async () => {
		const h = setup(5);
		expect(await recoverMakerOrders(h.args)).toBe(true);
		expect(h.updateStatus).toHaveBeenLastCalledWith(
			expect.objectContaining({
				status: "filled",
				total_shares: 5,
				filled_size_usdc: 3,
				fill_accounting_resolution: { matchedShares: 5, complete: true },
			}),
		);
	});
	it("settles a restarted non-conflicting exact matched floor from complete tape", async () => {
		const h = setup(5, null);
		expect(await recoverMakerOrders(h.args)).toBe(true);
		expect(h.updateStatus).toHaveBeenLastCalledWith(
			expect.objectContaining({
				status: "filled",
				total_shares: 5,
				fill_accounting_resolution: { matchedShares: 5, complete: true },
			}),
		);
	});
	it("requires a fresh exact quantity after a smaller authoritative observation", async () => {
		const h = setup(5, 2);
		expect(await recoverMakerOrders(h.args)).toBe(false);
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				status: "canceled",
				fill_accounting_pending: expect.objectContaining({
					matchedShares: 5,
					quantityConflict: true,
				}),
			}),
		);
	});
});
