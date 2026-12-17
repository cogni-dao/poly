// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { recoverMakerOrders } from "@/features/algorithms/market-maker/runtime/maker-stop-recovery";
import {
	type FillAccountingPending,
	type OrderLedger,
	PendingCancelLivenessConflictError,
} from "@/features/trading";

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
	initialStatus:
		| "open"
		| "partial"
		| "pending"
		| "canceled"
		| "filled" = "canceled",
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
					mode: initialMarker?.mode ?? "live",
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
							mode: initialMarker?.mode ?? "live",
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
		listOpenOrders: vi.fn(async (): Promise<Array<{ orderId: string }>> => []),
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
		expect(h.updateStatus).toHaveBeenLastCalledWith(
			expect.objectContaining({
				status: "partial",
				total_shares: 5,
				filled_size_usdc: 3,
				fill_accounting_pending: expect.objectContaining({
					matchedShares: 5,
					restingObservedAtMs: restingAtMs,
				}),
			}),
		);
		expect(
			h.updateStatus.mock.calls.every(
				([input]) => !input.fill_accounting_resolution,
			),
		).toBe(true);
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
				status: "partial",
				fill_accounting_pending: {
					matchedShares: 5,
					nonRestingObservedAtMs: 5000,
				},
			});
		},
	);
	it.each([
		["canceled", 2, "empty"],
		["filled", 2, "empty"],
		["canceled", 5, "empty"],
		["filled", 7, "empty"],
		["canceled", 2, "present"],
		["filled", 5, "failed"],
		["canceled", 7, "malformed"],
		["filled", 2, "missing"],
	] as const)(
		"saves positive tape on a stored %s row (%s shares, %s listing) while a partial receipt prevents stop",
		async (storedStatus, shares, listing) => {
			const h = setup(shares, 5, marker, storedStatus);
			h.args.read.mockRejectedValue(
				Object.assign(new Error("delayed tape"), {
					name: "FillAccountingPendingError",
					code: "fill_accounting_pending",
					orderId: "venue",
					matchedShares: 5,
					venueStatus: "partial",
				}),
			);
			if (listing === "present")
				h.args.listOpenOrders.mockResolvedValue([{ orderId: "venue" }]);
			if (listing === "failed")
				h.args.listOpenOrders.mockRejectedValue(new Error("unavailable"));
			if (listing === "malformed")
				h.args.listOpenOrders.mockResolvedValue([{ orderId: " venue " }]);
			const { listOpenOrders: _listing, ...withoutListing } = h.args;
			expect(
				await recoverMakerOrders({
					...(listing === "missing" ? withoutListing : h.args),
					clock: () => new Date(5000),
				}),
			).toBe(false);
			expect(h.args.readTrades).toHaveBeenCalledExactlyOnceWith("venue", {
				market: CONDITION,
				afterSec: -59,
			});
			const progress = h.updateStatus.mock.calls.findLast(
				([input]) => input.total_shares !== undefined,
			)?.[0];
			expect(progress).toMatchObject({
				status: "partial",
				total_shares: shares,
				filled_size_usdc: shares * 0.6,
				fill_accounting_pending: {
					matchedShares: Math.max(5, shares),
					restingObservedAtMs: 5000,
					firstPositiveAtMs: 1000,
					latestMatchedIncreaseAtMs: shares > 5 ? 5000 : 2000,
				},
			});
			expect(
				h.updateStatus.mock.calls.every(
					([input]) =>
						input.status === "partial" &&
						!input.fill_accounting_resolution &&
						!input.final_order_observation,
				),
			).toBe(true);
		},
	);
	it("continues positive accounting after a competing resting writer refuses a new slot release", async () => {
		const h = setup(2, 5, null, "open");
		h.args.read.mockRejectedValue(
			Object.assign(new Error("delayed tape"), {
				name: "FillAccountingPendingError",
				code: "fill_accounting_pending",
				orderId: "venue",
				matchedShares: 5,
				venueStatus: "filled",
			}),
		);
		h.updateStatus.mockImplementation(async (input) => {
			if (input.status === "canceled")
				throw new PendingCancelLivenessConflictError({
					...(input.fill_accounting_pending as FillAccountingPending),
					restingObservedAtMs: 6000,
				});
		});
		expect(
			await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
		).toBe(false);
		expect(h.updateStatus).toHaveBeenLastCalledWith(
			expect.objectContaining({
				status: "partial",
				total_shares: 2,
				filled_size_usdc: 1.2,
				fill_accounting_pending: expect.objectContaining({
					matchedShares: 5,
					restingObservedAtMs: 6000,
				}),
			}),
		);
	});
	it("keeps positive progress when a competing writer refuses completion", async () => {
		const h = setup(5);
		let savedShares = 0;
		h.updateStatus.mockImplementation(async (input) => {
			if (input.fill_accounting_resolution)
				throw new Error("ledger_final_accounting_unconfirmed");
			if (input.total_shares !== undefined)
				savedShares = input.total_shares as number;
		});
		expect(await recoverMakerOrders(h.args)).toBe(false);
		expect(savedShares).toBe(5);
	});
	it("a no-marker saved cancel cannot confirm stop over an authenticated resting listing", async () => {
		const h = setup(5, null, null);
		h.args.listOpenOrders.mockResolvedValue([{ orderId: "venue" }]);
		expect(await recoverMakerOrders(h.args)).toBe(false);
		expect(h.updateStatus).not.toHaveBeenCalled();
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
					status: "partial",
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
	it.each([null, marker])(
		"retains a partial trade with missing or unsettled cancel and resolves after settlement (marker %j)",
		async (prior) => {
			const ack = Date.parse("2026-12-16T00:00:00Z");
			for (const age of [null, 29999, 30000]) {
				const h = setup(5, null, prior);
				const list = h.args.ledger.listMakerRecoveryPage;
				if (!list) throw new Error("missing page");
				if (age === null)
					h.args.ledger.listMakerRecoveryPage = async (input) =>
						(await list(input)).map((row) => ({
							...row,
							attributes: { ...row.attributes, maker_cancel_ack: undefined },
						}));
				await recoverMakerOrders({
					...h.args,
					clock: () => new Date(ack + (age ?? 60000)),
				});
				const write = h.updateStatus.mock.calls.at(-1)?.[0];
				expect(write).toMatchObject({
					status: age === 30000 ? "filled" : "partial",
					total_shares: 5,
					filled_size_usdc: 3,
				});
				if (age !== 30000) {
					expect(write).toMatchObject({
						fill_accounting_pending: { matchedShares: 5 },
					});
					expect(write).not.toHaveProperty("fill_accounting_resolution");
				}
			}
		},
	);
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
				status: "partial",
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
					status: "partial",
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
			status: "partial",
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
					if (kind === "receipt") {
						expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
							status: "partial",
							total_shares: 5,
							filled_size_usdc: 3,
							fill_price: 0.6,
							realized_fill_source: "clob_associated_trades",
							fill_accounting_pending: protection,
						});
						expect(h.args.readTrades).not.toHaveBeenCalled();
					} else {
						expect(
							h.updateStatus.mock.calls.find(
								([input]) => input.total_shares !== undefined,
							)?.[0],
						).toMatchObject({
							status: "partial",
							total_shares: 5,
							filled_size_usdc: 3,
						});
					}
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
	it.each(["partial", "filled", "canceled"] as const)(
		"persists successful %s accounting without an initial marker across retries",
		async (status) => {
			const h = setup(5, null, null, "open");
			h.args.read.mockResolvedValue({
				found: {
					order_id: "venue",
					status,
					total_shares: 5,
					fill_price: 0.6,
					filled_size_usdc: 3,
					fees_usdc: 0.01,
					attributes: {
						realizedFillSource: "clob_associated_trades",
						venue_fill_role: "maker",
					},
				},
			});
			for (let retry = 0; retry < 2; retry++) {
				expect(
					await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
				).toBe(status !== "partial");
				expect(h.updateStatus).toHaveBeenCalledWith(
					expect.objectContaining({
						status: "partial",
						total_shares: 5,
						filled_size_usdc: 3,
						fill_price: 0.6,
						fees_usdc: 0.01,
						realized_fill_source: "clob_associated_trades",
						fill_accounting_pending: expect.objectContaining({
							matchedShares: 5,
						}),
					}),
				);
			}
			if (status === "partial")
				expect(
					h.updateStatus.mock.calls.every(
						([input]) => !input.fill_accounting_resolution,
					),
				).toBe(true);
		},
	);
	it.each(["filled", "canceled"] as const)(
		"resolves a verified %s paper receipt against the durable marker",
		async (status) => {
			const h = setup(5, 5, { ...marker, mode: "paper" });
			h.args.read.mockResolvedValue({
				found: {
					order_id: "venue",
					status,
					total_shares: 5,
					filled_size_usdc: 3,
					fill_price: 0.6,
				},
			});
			expect(await recoverMakerOrders({ ...h.args, mode: "paper" })).toBe(true);
			expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
				status,
				realized_fill_source: "paper_order_receipt",
				fill_accounting_resolution: {
					matchedShares: 5,
					complete: true,
					expectedPending: { mode: "paper", orderId: "venue" },
				},
			});
		},
	);
	it("credits a successful below-floor subset without completing recovery", async () => {
		const h = setup(2, null);
		h.args.read.mockResolvedValue({
			found: {
				order_id: "venue",
				status: "filled",
				total_shares: 2,
				fill_price: 0.6,
				filled_size_usdc: 1.2,
				attributes: { realizedFillSource: "clob_associated_trades" },
			},
		});
		expect(
			await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
		).toBe(false);
		expect(h.updateStatus).toHaveBeenLastCalledWith(
			expect.objectContaining({
				status: "partial",
				total_shares: 2,
				filled_size_usdc: 1.2,
				fill_accounting_pending: expect.objectContaining({
					matchedShares: 5,
					quantityConflict: true,
				}),
			}),
		);
		expect(
			h.updateStatus.mock.calls.every(
				([input]) => !input.fill_accounting_resolution,
			),
		).toBe(true);
	});
	it.each(["source", "price", "cost", "regression", "write"] as const)(
		"keeps successful receipt unresolved on %s failure",
		async (kind) => {
			const h = setup(7, null);
			if (kind === "regression") {
				const list = h.args.ledger.listMakerRecoveryPage;
				if (!list) throw new Error("missing recovery listing");
				h.args.ledger.listMakerRecoveryPage = async (input) =>
					(await list(input)).map((row) => ({
						...row,
						attributes: { ...row.attributes, filled_size_usdc: 5 },
					}));
			}
			h.args.read.mockResolvedValue({
				found: {
					order_id: "venue",
					status: "filled",
					total_shares: 7,
					fill_price: kind === "price" ? Number.NaN : 0.6,
					filled_size_usdc: kind === "cost" ? 8 : 4.2,
					attributes: {
						realizedFillSource:
							kind === "source" ? "unverified" : "clob_associated_trades",
					},
				},
			});
			if (kind === "write")
				h.updateStatus.mockImplementation(async (input) => {
					if (input.total_shares) throw new Error("ledger unavailable");
				});
			expect(
				await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
			).toBe(false);
			expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
				fill_accounting_pending: { matchedShares: 7 },
			});
			expect(
				h.updateStatus.mock.calls.every(
					([input]) => !input.fill_accounting_resolution,
				),
			).toBe(true);
			if (kind !== "write")
				expect(
					h.updateStatus.mock.calls.every(
						([input]) => input.total_shares === undefined,
					),
				).toBe(true);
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
	it.each(["refused", "same_pass", "settling", "settled"] as const)(
		"no-marker zero accounting requires a settled saved acknowledgment: %s",
		async (kind) => {
			const h = setup(0, null, null, "open");
			const ackMs = Date.parse("2026-12-16T00:00:00Z");
			const list = h.args.ledger.listMakerRecoveryPage;
			if (!list) throw new Error("missing test recovery listing");
			if (kind === "refused" || kind === "same_pass")
				h.args.ledger.listMakerRecoveryPage = async (input) =>
					(await list(input)).map((row) => ({
						...row,
						attributes: { ...row.attributes, maker_cancel_ack: undefined },
					}));
			if (kind === "same_pass") {
				h.args.cancel.mockResolvedValue({ status: "canceled" });
				h.args.ledger.recordMakerCancelAck = vi.fn(async () => {});
			}
			const stopped = await recoverMakerOrders({
				...h.args,
				clock: () => new Date(ackMs + (kind === "settling" ? 29_999 : 30_000)),
			});
			expect(stopped).toBe(kind !== "refused");
			const final = h.updateStatus.mock.calls.find(
				([update]) => update.final_order_observation,
			)?.[0];
			if (kind === "settled")
				expect(final).toMatchObject({
					filled_size_usdc: 0,
					final_order_observation: { fill_evidence: "clob_order_trades_zero" },
				});
			else expect(final).toBeUndefined();
		},
	);
	it.each(["executed_shares", "total_shares", "filled_size_usdc"] as const)(
		"no-marker zero cannot erase accepted positive %s",
		async (field) => {
			const h = setup(0, null, null);
			const list = h.args.ledger.listMakerRecoveryPage;
			if (!list) throw new Error("missing test recovery listing");
			h.args.ledger.listMakerRecoveryPage = async (input) =>
				(await list(input)).map((row) => ({
					...row,
					...(field === "executed_shares" ? { executed_shares: 2 } : {}),
					attributes: {
						...row.attributes,
						...(field !== "executed_shares" ? { [field]: 2 } : {}),
					},
				}));
			await recoverMakerOrders({
				...h.args,
				clock: () => new Date("2026-12-16T00:01:00Z"),
			});
			expect(
				h.updateStatus.mock.calls.some(
					([update]) => update.final_order_observation !== undefined,
				),
			).toBe(false);
		},
	);
	it("a larger tape records the return time before deferred ledger work once", async () => {
		const h = setup(7, 5);
		let now = 5000;
		h.args.readTrades.mockImplementation(async () => {
			now = 6000;
			return {
				orderId: "venue",
				filledShares: 7,
				filledUsdc: 4.2,
				fillPrice: 0.6,
				tradeIds: ["trade"],
			};
		});
		h.updateStatus.mockImplementation(async () => {
			now += 1000;
		});
		expect(
			await recoverMakerOrders({ ...h.args, clock: () => new Date(now) }),
		).toBe(false);
		const pendingWrites = h.updateStatus.mock.calls
			.map(
				([update]) =>
					update.fill_accounting_pending as FillAccountingPending | undefined,
			)
			.filter((pending) => pending?.matchedShares === 7);
		expect(pendingWrites.length).toBeGreaterThan(0);
		expect(
			pendingWrites.every(
				(pending) => pending?.latestMatchedIncreaseAtMs === 6000,
			),
		).toBe(true);
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
			status: "partial",
			total_shares: 7,
			filled_size_usdc: 4.2,
			fill_accounting_pending: { quantityConflict: true },
		});
	});
	it("a no-marker trade read started before settlement cannot finalize after a delayed return", async () => {
		const h = setup(0, null, null);
		let now = Date.parse("2026-12-16T00:00:20Z");
		h.args.readTrades.mockImplementation(async () => {
			now += 20_000;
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
		).toBe(true);
		expect(
			h.updateStatus.mock.calls.some(
				([update]) => update.final_order_observation !== undefined,
			),
		).toBe(false);
	});
	it.each(["cost", "price", "trade_ids", "listing_failure"] as const)(
		"no-marker malformed or unavailable zero evidence stays unresolved: %s",
		async (kind) => {
			const h = setup(0, null, null);
			if (kind === "listing_failure")
				h.args.listOpenOrders.mockRejectedValue(new Error("unavailable"));
			else
				h.args.readTrades.mockResolvedValue({
					orderId: "venue",
					filledShares: 0,
					filledUsdc: kind === "cost" ? 1 : 0,
					fillPrice: kind === "price" ? 0.6 : null,
					tradeIds: kind === "trade_ids" ? ["trade"] : [],
				});
			expect(
				await recoverMakerOrders({
					...h.args,
					clock: () => new Date("2026-12-16T00:01:00Z"),
				}),
			).toBe(true);
			expect(
				h.updateStatus.mock.calls.some(
					([update]) => update.final_order_observation !== undefined,
				),
			).toBe(false);
		},
	);
	it("requires direct authoritative quantity and tape to agree within one tolerance", async () => {
		const h = setup(10000.000009, 9999.999991, {
			...marker,
			matchedShares: 10000,
		});
		expect(
			await recoverMakerOrders({ ...h.args, clock: () => new Date(5000) }),
		).toBe(false);
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
			status: "partial",
			total_shares: 10000.000009,
		});
		expect(
			h.updateStatus.mock.calls.some(
				([update]) => update.fill_accounting_resolution !== undefined,
			),
		).toBe(false);
	});
	it("a cached open listing started before a newer cancel does not undo genuine stop", async () => {
		const h = setup(0, null, null, "open");
		const list = h.args.ledger.listMakerRecoveryPage;
		if (!list) throw new Error("missing test recovery listing");
		const [row] = await list({ billingAccountId: "account", mode: "live" });
		if (!row) throw new Error("missing test recovery row");
		h.args.ledger.listMakerRecoveryPage = async () => [
			{
				...row,
				attributes: { ...row.attributes, maker_cancel_ack: undefined },
			},
			{
				...row,
				client_order_id: "client2",
				order_id: "venue2",
				attributes: { ...row.attributes, maker_cancel_ack: undefined },
			},
		];
		let now = 1000;
		let listingStarted!: () => void;
		const listing = new Promise<void>((resolve) => {
			listingStarted = resolve;
		});
		h.args.cancel.mockImplementation(async (orderId: string) => {
			if (orderId === "venue2") {
				await listing;
				now = 2000;
			}
			return { status: "canceled" };
		});
		h.args.ledger.recordMakerCancelAck = vi.fn(async () => {});
		h.args.listOpenOrders.mockImplementation(async () => {
			listingStarted();
			return [{ orderId: "venue2" }];
		});
		expect(
			await recoverMakerOrders({ ...h.args, clock: () => new Date(now) }),
		).toBe(true);
		expect(
			h.updateStatus.mock.calls.some(
				([update]) => update.final_order_observation !== undefined,
			),
		).toBe(false);
	});
});
