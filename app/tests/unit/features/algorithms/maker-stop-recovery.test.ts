// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { recoverMakerOrders } from "@/features/algorithms/market-maker/runtime/maker-stop-recovery";
import type { FillAccountingPending, OrderLedger } from "@/features/trading";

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

function setup(
	shares: number,
	hint: number | null = 5,
	initialMarker: FillAccountingPending | null = marker,
	initialStatus: "open" | "partial" | "pending" | "canceled" = "canceled",
) {
	const updateStatus = vi.fn(async (_input: Record<string, unknown>) => {});
	const args = {
		ledger: {
			listMakerRecoveryPage: vi.fn(async () => [
				{
					billing_account_id: "account",
					client_order_id: "client",
					order_id: "venue",
					status: initialStatus,
					mode: "live",
					created_at: new Date(1000),
					updated_at: new Date(2000),
					attributes: {
						condition_id: CONDITION,
						limit_price: 0.99,
						token_id: "token",
						fill_accounting_pending: initialMarker,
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
		cancel: vi
			.fn()
			.mockResolvedValue({ status: "not_canceled", reason: "already matched" }),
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
	it("retains a resting partial after refused cancel and not_found when the authenticated listing fails", async () => {
		const restingAtMs = Date.parse("2027-01-01T00:00:00Z");
		const h = setup(5, null, { ...marker, restingObservedAtMs: restingAtMs });
		h.args.cancel.mockResolvedValue({
			status: "not_canceled",
			reason: "still live",
		});
		h.args.listOpenOrders.mockRejectedValue(
			new Error("incomplete authenticated listing"),
		);
		expect(
			await recoverMakerOrders({
				...h.args,
				clock: () => new Date(restingAtMs + 1000),
			}),
		).toBe(false);
		expect(h.args.cancel).toHaveBeenCalledWith("venue");
		expect(h.args.readTrades).not.toHaveBeenCalled();
		expect(h.updateStatus).not.toHaveBeenCalled();
	});
	it.each(["filled", "canceled"] as const)(
		"persists first %s pending liveness before empty or failing tape and preserves its timestamp on retry",
		async (venueStatus) => {
			const h = setup(0, 5, null, "open");
			const terminalError = Object.assign(new Error("delayed tape"), {
				name: "FillAccountingPendingError",
				code: "fill_accounting_pending",
				orderId: "venue",
				matchedShares: 5,
				venueStatus,
			});
			h.args.read.mockRejectedValue(terminalError);
			expect(
				await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
			).toBe(false);
			const saved = h.updateStatus.mock.calls[0]?.[0]
				.fill_accounting_pending as FillAccountingPending;
			expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
				status: "canceled",
				fill_accounting_pending: {
					matchedShares: 5,
					nonRestingObservedAtMs: 5000,
				},
			});
			const restarted = setup(0, 5, saved, "canceled");
			restarted.args.read.mockRejectedValue(terminalError);
			restarted.args.readTrades.mockRejectedValue(new Error("unavailable"));
			expect(
				await recoverMakerOrders({
					...restarted.args,
					clock: () => new Date(6000),
				}),
			).toBe(false);
			expect(restarted.updateStatus.mock.calls[0]?.[0]).toMatchObject({
				status: "canceled",
				fill_accounting_pending: {
					matchedShares: 5,
					nonRestingObservedAtMs: 5000,
				},
			});
		},
	);
	it("does not settle a newer partial pending receipt from an older cancel or an empty open-order snapshot", async () => {
		const h = setup(5);
		h.args.read.mockRejectedValue(
			Object.assign(new Error("delayed tape"), {
				name: "FillAccountingPendingError",
				code: "fill_accounting_pending",
				orderId: "venue",
				matchedShares: 5,
				venueStatus: "partial",
			}),
		);
		expect(
			await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
		).toBe(false);
		expect(h.updateStatus).toHaveBeenLastCalledWith(
			expect.objectContaining({
				fill_accounting_pending: expect.objectContaining({
					restingObservedAtMs: 5000,
				}),
			}),
		);
		expect(h.args.readTrades).not.toHaveBeenCalled();
	});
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
				fill_accounting_resolution: expect.objectContaining({
					matchedShares: 5,
					complete: true,
				}),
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
				fill_accounting_resolution: expect.objectContaining({
					matchedShares: 5,
					complete: true,
				}),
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
	it.each([null, 5, 7])(
		"persists a complete receipt above initial floor %s before settlement",
		async (floor) => {
			const prior = {
				...marker,
				matchedShares: floor,
				firstPositiveAtMs: floor === null ? null : 1000,
				latestMatchedIncreaseAtMs: floor === null ? null : 2000,
			};
			const h = setup(7, null, prior);
			h.args.read.mockResolvedValue({
				found: {
					order_id: "venue",
					client_order_id: "client",
					status: "filled",
					total_shares: 7,
					fill_price: 0.6,
					filled_size_usdc: 4.2,
					submitted_at: new Date(5000).toISOString(),
					attributes: { realizedFillSource: "clob_associated_trades" },
				},
			});
			let durable = prior;
			h.updateStatus.mockImplementation(async (input) => {
				if (input.fill_accounting_pending)
					durable = input.fill_accounting_pending as typeof prior;
				if (input.fill_accounting_resolution)
					expect(
						(input.fill_accounting_resolution as { expectedPending: unknown })
							.expectedPending,
					).toEqual(durable);
			});
			expect(
				await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
			).toBe(true);
			expect(h.updateStatus).toHaveBeenLastCalledWith(
				expect.objectContaining({
					status: "filled",
					fill_accounting_resolution: expect.objectContaining({
						matchedShares: 7,
						expectedPending: expect.objectContaining({
							matchedShares: 7,
							firstPositiveAtMs: floor === null ? 5000 : 1000,
							latestMatchedIncreaseAtMs: floor === 7 ? 2000 : 5000,
						}),
					}),
				}),
			);
			if (floor !== 7) {
				expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
					status: "canceled",
					fill_accounting_pending: { matchedShares: 7 },
				});
				expect(h.updateStatus.mock.calls[0]?.[0]).not.toHaveProperty(
					"filled_size_usdc",
				);
			}
		},
	);
	it("retains advanced protection and reports incomplete when settlement rejects stale ownership", async () => {
		const h = setup(7, null);
		h.args.read.mockResolvedValue({
			found: {
				order_id: "venue",
				status: "filled",
				total_shares: 7,
				fill_price: 0.6,
				filled_size_usdc: 4.2,
				attributes: { realizedFillSource: "clob_associated_trades" },
			},
		});
		h.updateStatus.mockImplementation(async (input) => {
			if (input.fill_accounting_resolution)
				throw new Error("ledger_final_accounting_unconfirmed");
		});
		expect(
			await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
		).toBe(false);
		expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
			status: "canceled",
			fill_accounting_pending: {
				matchedShares: 7,
				latestMatchedIncreaseAtMs: 5000,
			},
		});
	});
	it("clears an unknown marker only with settled exact cancel plus exhaustive zero tape", async () => {
		const unknown = {
			...marker,
			matchedShares: null,
			firstPositiveAtMs: null,
			latestMatchedIncreaseAtMs: null,
		};
		const h = setup(0, null, unknown);
		expect(
			await recoverMakerOrders({
				...h.args,
				clock: () => new Date("2026-12-16T00:01:00Z"),
			}),
		).toBe(true);
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				status: "canceled",
				total_shares: 0,
				final_order_observation: expect.objectContaining({
					source: "venue_trade_history",
				}),
				fill_accounting_resolution: {
					matchedShares: 0,
					complete: true,
					expectedPending: unknown,
				},
			}),
		);
	});
	it("retains unknown accounting before its cancel acknowledgment settles", async () => {
		const unknown = {
			...marker,
			matchedShares: null,
			firstPositiveAtMs: null,
			latestMatchedIncreaseAtMs: null,
		};
		const h = setup(0, null, unknown);
		expect(
			await recoverMakerOrders({
				...h.args,
				clock: () => new Date("2026-12-16T00:00:10Z"),
			}),
		).toBe(false);
		expect(
			h.updateStatus.mock.calls.some(
				([update]) => update.fill_accounting_resolution !== undefined,
			),
		).toBe(false);
	});
	it.each(["error", "receipt"] as const)(
		"retains delayed/tied resting ownership and accepts genuinely newer terminal %s",
		async (kind) => {
			for (const offset of [1000, 2000, 3000]) {
				let now = 100_000 + offset;
				const prior = {
					...marker,
					matchedShares: 2,
					restingObservedAtMs: 102_000,
				};
				const h = setup(5, null, prior, "open");
				let release!: () => void;
				let started!: () => void;
				const blocked = new Promise<void>((resolve) => {
					release = resolve;
				});
				const reading = new Promise<void>((resolve) => {
					started = resolve;
				});
				h.args.read.mockImplementation(async () => {
					started();
					await blocked;
					if (kind === "error")
						throw Object.assign(new Error("delayed terminal"), {
							name: "FillAccountingPendingError",
							code: "fill_accounting_pending",
							orderId: "venue",
							matchedShares: 5,
							limitPrice: 0.7,
							venueStatus: "filled",
						});
					return {
						found: {
							order_id: "venue",
							client_order_id: "client",
							status: "filled",
							total_shares: 5,
							fill_price: 0.6,
							filled_size_usdc: 3,
							submitted_at: new Date(now).toISOString(),
							attributes: { realizedFillSource: "clob_associated_trades" },
						},
					};
				});
				const running = recoverMakerOrders({
					...h.args,
					clock: () => new Date(now),
				});
				await reading;
				now = 105_000;
				release();
				expect(await running).toBe(offset > 2000);
				expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
					fill_accounting_pending: {
						matchedShares: 5,
						nonRestingObservedAtMs: 100_000 + offset,
						latestMatchedIncreaseAtMs: 105_000,
					},
				});
				if (offset <= 2000) {
					expect(h.updateStatus).toHaveBeenCalledTimes(1);
					const protectedUpdate = h.updateStatus.mock.calls[0]?.[0];
					expect(protectedUpdate).toMatchObject({
						status: kind === "receipt" ? "partial" : "open",
						fill_accounting_pending: {
							matchedShares: 5,
							limitPrice: 0.7,
							firstPositiveAtMs: marker.firstPositiveAtMs,
							restingObservedAtMs: 102_000,
							nonRestingObservedAtMs: 100_000 + offset,
						},
					});
					// The stale terminal receipt cannot settle over the newer/tied
					// resting fact. Its five shares retain the conservative $3.50 bound.
					const protection =
						protectedUpdate?.fill_accounting_pending as FillAccountingPending;
					expect(
						(protection.matchedShares ?? 0) * (protection.limitPrice ?? 0),
					).toBe(3.5);
					for (const field of [
						"fill_accounting_resolution",
						"final_order_observation",
						"filled_size_usdc",
						"total_shares",
						"fill_price",
					])
						expect(protectedUpdate).not.toHaveProperty(field);
					expect(h.args.listOpenOrders).not.toHaveBeenCalled();
					expect(h.args.readTrades).not.toHaveBeenCalled();
				} else {
					expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
						status: "filled",
						total_shares: 5,
						filled_size_usdc: 3,
						fill_price: 0.6,
						fill_accounting_resolution: { matchedShares: 5, complete: true },
					});
				}
			}
		},
	);
	it("records cancel request causality separately from acknowledgment receipt time", async () => {
		const h = setup(0, null, null, "open");
		let now = 1000;
		const recordMakerCancelAck = vi.fn(async () => {});
		h.args.ledger.recordMakerCancelAck = recordMakerCancelAck;
		h.args.cancel.mockImplementation(async () => {
			now = 40_000;
			return { status: "canceled" };
		});
		// No saved acknowledgment may skip this cancellation attempt.
		const list = h.args.ledger.listMakerRecoveryPage;
		if (!list) throw new Error("missing test recovery listing");
		h.args.ledger.listMakerRecoveryPage = async (input) =>
			(await list(input)).map((row) => ({
				...row,
				attributes: { ...row.attributes, maker_cancel_ack: undefined },
			}));
		await recoverMakerOrders({ ...h.args, clock: () => new Date(now) });
		expect(recordMakerCancelAck).toHaveBeenCalledWith(
			expect.objectContaining({
				observedAt: new Date(40_000).toISOString(),
				observationStartedAtMs: 1000,
			}),
		);
	});
	it("cannot use zero history started before acknowledgment settlement even when it finishes later", async () => {
		const unknown = {
			...marker,
			matchedShares: null,
			firstPositiveAtMs: null,
			latestMatchedIncreaseAtMs: null,
		};
		const h = setup(0, null, unknown);
		let now = Date.parse("2026-12-16T00:00:20Z");
		h.args.readTrades.mockImplementation(async () => {
			now = Date.parse("2026-12-16T00:00:40Z");
			return {
				orderId: "venue",
				filledShares: 0,
				filledUsdc: 0,
				fillPrice: null,
				tradeIds: [],
			};
		});
		expect(
			await recoverMakerOrders({ ...h.args, clock: () => new Date(now) }),
		).toBe(false);
		expect(
			h.updateStatus.mock.calls.every(
				([update]) => update.fill_accounting_resolution === undefined,
			),
		).toBe(true);
	});
});
