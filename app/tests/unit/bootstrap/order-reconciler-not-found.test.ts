// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `tests/unit/bootstrap/order-reconciler-not-found`
 * Purpose: bug.5135 — the shared order reconciler resolves a venue not_found
 *   order only on a closed market, from an exhaustive authenticated CLOB
 *   trade-history read attributed by exact order id (poly-order-lifecycle
 *   rule 3), and the ledger accepts exactly that zero-trade evidence.
 * Side-effects: none
 * Links: bug.5135, poly-order-lifecycle
 * @internal
 */

import type {
	BatchOrderTradeFillsResult,
	OrderTradeFills,
} from "@cogni/poly-market-provider";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
	MAX_NOT_FOUND_BATCH_ORDERS,
	MAX_NOT_FOUND_BATCH_READS_PER_TICK,
	MAX_NOT_FOUND_MARKET_READS_PER_TICK,
	MAX_NOT_FOUND_RESOLUTIONS_PER_TICK,
	type OrderReconcilerDeps,
	runReconcileOnce,
} from "@/bootstrap/jobs/order-reconciler.job";
import {
	isLedgerRestingOrder,
	ledgerCountedIntentUsdc,
	ledgerFinalCancellationUsdc,
	tradeHistoryZeroObservation,
} from "@/features/trading";
import { createOrderLedger } from "@/features/trading/order-ledger";
import type { LedgerRow } from "@/features/trading/order-ledger.types";
import { finalCancellationProven } from "@/shared/db/order-ledger-predicates";

const NOW = new Date("2026-12-13T00:20:00Z");
const COND = `0x${"ab".repeat(32)}`;

function row(overrides: Partial<LedgerRow> = {}): LedgerRow {
	return {
		target_id: "target",
		fill_id: "fill",
		observed_at: NOW,
		client_order_id: "coid-1",
		billing_account_id: "acct-1",
		order_id: "0xorder",
		status: "open",
		position_lifecycle: null,
		mode: "live",
		created_at: new Date("2026-12-12T22:00:00Z"),
		updated_at: new Date("2026-12-12T22:00:00Z"),
		synced_at: null,
		attributes: {
			size_usdc: 4.95,
			limit_price: 0.99,
			token_id: "111",
			condition_id: COND,
		},
		...overrides,
	};
}

function fills(over: Partial<OrderTradeFills> = {}): OrderTradeFills {
	return {
		orderId: "0xorder",
		filledShares: 0,
		filledUsdc: 0,
		fillPrice: null,
		tradeIds: [],
		...over,
	};
}

function harness(
	rows: LedgerRow[],
	opts: {
		closed?: boolean | null;
		trades?: () => Promise<OrderTradeFills>;
		wired?: boolean;
	} = {},
) {
	const updateStatus = vi.fn(async (_input: Record<string, unknown>) => {});
	const leaf = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
	const readMarketClosed = vi.fn(async () =>
		opts.closed === undefined ? true : opts.closed,
	);
	const getOrderTradesForTenant = vi.fn(opts.trades ?? (async () => fills()));
	const getOrderForTenant = vi.fn(async () => ({
		status: "not_found" as const,
	}));
	const onOrderChanged = vi.fn();
	const deps = {
		ledger: {
			listOpenOrPending: async () => rows,
			updateStatus,
			markSynced: vi.fn(async () => {}),
			markReconcileAttempted: vi.fn(async () => {}),
		},
		getOrderForTenant,
		...(opts.wired === false
			? {}
			: { readMarketClosed, getOrderTradesForTenant }),
		onOrderChanged,
		logger: { ...leaf, child: () => leaf },
		metrics: { incr: vi.fn(), observe: vi.fn() },
		notFoundGraceMs: 1,
		clock: () => NOW,
	} as unknown as OrderReconcilerDeps;
	return {
		deps,
		leaf,
		updateStatus,
		readMarketClosed,
		getOrderTradesForTenant,
		getOrderForTenant,
		onOrderChanged,
	};
}

const resolvedLine = (h: ReturnType<typeof harness>) =>
	h.leaf.info.mock.calls
		.map(([o]) => o as Record<string, unknown>)
		.find((o) => o.event === "poly.reconciler.not_found_resolved");
const notFoundLine = (h: ReturnType<typeof harness>) =>
	h.leaf.info.mock.calls
		.map(([o]) => o as Record<string, unknown>)
		.find((o) => o.event === "poly.reconciler.not_found");

describe("order reconciler: not_found on a closed market (bug.5135)", () => {
	it("zero attributed trades → canceled with clob_order_trades_zero; the reservation releases", async () => {
		const h = harness([row()]);
		await runReconcileOnce(h.deps);
		expect(h.readMarketClosed).toHaveBeenCalledWith(COND);
		expect(h.getOrderTradesForTenant).toHaveBeenCalledWith(
			"acct-1",
			"0xorder",
			{
				market: COND,
				afterSec: Math.floor(Date.parse("2026-12-12T22:00:00Z") / 1000) - 300,
			},
		);
		expect(h.updateStatus).toHaveBeenCalledExactlyOnceWith({
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "canceled",
			filled_size_usdc: 0,
			reason: "not_found_closed_market",
			final_order_observation: tradeHistoryZeroObservation(
				"0xorder",
				NOW.toISOString(),
			),
		});
		expect(resolvedLine(h)).toMatchObject({
			order_id: "0xorder",
			to: "canceled",
			reason: "not_found_closed_market",
			evidence: "clob_order_trades_zero",
			trades_n: 0,
			filled_shares: 0,
			released_usdc: 4.95,
		});
		expect(h.onOrderChanged).toHaveBeenCalledWith(expect.anything(), {
			status: "canceled",
			reason: "not_found_closed_market",
		});
	});

	it("attributed trades → filled receipt with clob_associated_trades, never a release of the fill", async () => {
		const h = harness([row()], {
			trades: async () =>
				fills({
					filledShares: 5,
					filledUsdc: 4.95,
					fillPrice: 0.99,
					tradeIds: ["t-1"],
				}),
		});
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).toHaveBeenCalledExactlyOnceWith({
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "filled",
			filled_size_usdc: 4.95,
			fill_price: 0.99,
			total_shares: 5,
			realized_fill_source: "clob_associated_trades",
			reason: "not_found_closed_market",
		});
		expect(resolvedLine(h)).toMatchObject({
			to: "filled",
			evidence: "clob_associated_trades",
			trades_n: 1,
			filled_shares: 5,
			released_usdc: 0,
		});
	});

	it.each([
		["the market still trades", { closed: false }, "market_open"],
		["the market state is unreadable", { closed: null }, "market_unreadable"],
		[
			"the trade history is unreadable",
			{
				trades: async () => {
					throw new Error("page cap");
				},
			},
			"trades_unreadable",
		],
		[
			"the trade read names another order",
			{ trades: async () => fills({ orderId: "0xother" }) },
			"trades_unreadable",
		],
		["no resolver is wired", { wired: false }, "unsupported"],
	] as const)(
		"keeps the reservation when %s",
		async (_case, opts, resolution) => {
			const h = harness([row()], opts);
			await runReconcileOnce(h.deps);
			expect(h.updateStatus).not.toHaveBeenCalled();
			expect(resolvedLine(h)).toBeUndefined();
			expect(notFoundLine(h)).toMatchObject({
				order_id: "0xorder",
				resolution,
			});
		},
	);

	it("keeps a row without a condition id reserved and never reads its trades", async () => {
		const h = harness([row({ attributes: { size_usdc: 1 } })]);
		await runReconcileOnce(h.deps);
		expect(h.getOrderTradesForTenant).not.toHaveBeenCalled();
		expect(h.updateStatus).not.toHaveBeenCalled();
		expect(notFoundLine(h)).toMatchObject({ resolution: "condition_unknown" });
	});

	it("paper: resolves from the paper sidecar's not_found order read (paper_order_receipt), never CLOB trades", async () => {
		const h = harness([row({ mode: "paper" })]);
		await runReconcileOnce(h.deps);
		expect(h.getOrderForTenant).toHaveBeenCalledWith(
			"acct-1",
			"0xorder",
			"paper",
		);
		expect(h.getOrderTradesForTenant).not.toHaveBeenCalled();
		const update = h.updateStatus.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(update).toMatchObject({
			status: "canceled",
			filled_size_usdc: 0,
			reason: "not_found_closed_market",
			final_order_observation: {
				source: "venue_get_order",
				order_id: "0xorder",
				status: "canceled",
				filled_size_usdc: 0,
				fill_evidence: "paper_order_receipt",
			},
		});
		const released = row({
			mode: "paper",
			status: "canceled",
			attributes: {
				size_usdc: 4.95,
				final_order_observation: update.final_order_observation,
			},
		});
		expect(isLedgerRestingOrder(released)).toBe(false);
		expect(ledgerCountedIntentUsdc(released)).toBe(0);
		expect(resolvedLine(h)).toMatchObject({
			mode: "paper",
			evidence: "paper_order_receipt",
			trades_n: 0,
			released_usdc: 4.95,
		});
	});

	it("paper: a saved partial fill stays counted; only the unfilled remainder releases", async () => {
		const h = harness([
			row({
				mode: "paper",
				executed_shares: 2,
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 1.98,
					condition_id: COND,
				},
			}),
		]);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				status: "canceled",
				filled_size_usdc: 1.98,
				total_shares: 2,
				fill_price: 0.99,
				realized_fill_source: "paper_order_receipt",
				final_order_observation: expect.objectContaining({
					filled_size_usdc: 1.98,
					fill_evidence: "paper_order_receipt",
				}),
			}),
		);
		expect(resolvedLine(h)).toMatchObject({ released_usdc: 2.97 });
	});

	it("paper: an incoherent saved fill keeps the reservation", async () => {
		const h = harness([
			row({
				mode: "paper",
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 1,
					condition_id: COND,
				},
			}),
		]);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).not.toHaveBeenCalled();
		expect(notFoundLine(h)).toMatchObject({ resolution: "paper_fill_unknown" });
	});

	it("paper: a prior-boot order (simulatorLost) settles its saved fill on an open market (bug.5201)", async () => {
		const lost = { issuedBoot: "0123456789ab", currentBoot: "ba9876543210" };
		const partial = row({
			mode: "paper",
			executed_shares: 2,
			attributes: {
				size_usdc: 4.95,
				filled_size_usdc: 1.98,
				condition_id: COND,
			},
		});
		const h = harness([partial], { closed: false });
		h.getOrderForTenant.mockImplementation(async () => ({
			status: "not_found" as const,
			simulatorLost: lost,
		}));
		await runReconcileOnce(h.deps);
		expect(h.readMarketClosed).not.toHaveBeenCalled();
		expect(h.getOrderTradesForTenant).not.toHaveBeenCalled();
		const update = h.updateStatus.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(update).toMatchObject({
			status: "canceled",
			filled_size_usdc: 1.98,
			total_shares: 2,
			realized_fill_source: "paper_order_receipt",
			reason: "paper_simulator_lost",
			final_order_observation: {
				source: "paper_simulator_lost",
				order_id: "0xorder",
				status: "canceled",
				filled_size_usdc: 1.98,
				fill_evidence: "paper_order_receipt",
				issued_boot: lost.issuedBoot,
				current_boot: lost.currentBoot,
			},
		});
		const settled = row({
			mode: "paper",
			status: "canceled",
			executed_shares: 2,
			attributes: {
				size_usdc: 4.95,
				filled_size_usdc: 1.98,
				final_order_observation: update.final_order_observation,
			},
		});
		expect(isLedgerRestingOrder(settled)).toBe(false);
		expect(ledgerCountedIntentUsdc(settled)).toBe(1.98);
		expect(resolvedLine(h)).toMatchObject({
			reason: "paper_simulator_lost",
			issued_boot: lost.issuedBoot,
			current_boot: lost.currentBoot,
			released_usdc: 2.97,
		});
	});

	it("live: simulatorLost on a live row proves nothing; the open market keeps it", async () => {
		const h = harness([row()], { closed: false });
		h.getOrderForTenant.mockImplementation(async () => ({
			status: "not_found" as const,
			simulatorLost: {
				issuedBoot: "0123456789ab",
				currentBoot: "ba9876543210",
			},
		}));
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).not.toHaveBeenCalled();
		expect(notFoundLine(h)).toMatchObject({ resolution: "market_open" });
	});

	it("resolves canceled-unproven rows (e.g. a quote session's not_found cancel) and bounds work per tick", async () => {
		const rows = Array.from(
			{ length: MAX_NOT_FOUND_RESOLUTIONS_PER_TICK + 3 },
			(_, i) => row({ client_order_id: `coid-${i}`, status: "canceled" }),
		);
		const h = harness(rows);
		await runReconcileOnce(h.deps);
		expect(h.getOrderTradesForTenant).toHaveBeenCalledTimes(
			MAX_NOT_FOUND_RESOLUTIONS_PER_TICK,
		);
		expect(h.readMarketClosed).toHaveBeenCalledOnce();
		expect(h.updateStatus).toHaveBeenCalledTimes(
			MAX_NOT_FOUND_RESOLUTIONS_PER_TICK,
		);
	});

	it("open-market rows spend no resolution budget; closed-market rows behind them still resolve this tick", async () => {
		const OPEN = `0x${"cd".repeat(32)}`;
		const openRows = Array.from({ length: 124 }, (_, i) =>
			row({
				client_order_id: `open-${i}`,
				attributes: { size_usdc: 1, condition_id: OPEN },
			}),
		);
		const closedRows = Array.from({ length: 3 }, (_, i) =>
			row({ client_order_id: `closed-${i}` }),
		);
		const h = harness([...openRows, ...closedRows]);
		h.readMarketClosed.mockImplementation(async (c: string) => c !== OPEN);
		await runReconcileOnce(h.deps);
		// One market read per distinct condition, cached for every row.
		expect(h.readMarketClosed).toHaveBeenCalledTimes(2);
		expect(h.getOrderTradesForTenant).toHaveBeenCalledTimes(3);
		expect(h.updateStatus).toHaveBeenCalledTimes(3);
		const resolutions = h.leaf.info.mock.calls
			.map(([o]) => o as Record<string, unknown>)
			.filter((o) => o.event === "poly.reconciler.not_found")
			.map((o) => o.resolution);
		expect(resolutions.filter((r) => r === "market_open")).toHaveLength(124);
		expect(resolutions).not.toContain("budget_exhausted");
	});

	it("bounds distinct market-state reads per tick", async () => {
		const rows = Array.from(
			{ length: MAX_NOT_FOUND_MARKET_READS_PER_TICK + 2 },
			(_, i) =>
				row({
					client_order_id: `m-${i}`,
					attributes: {
						size_usdc: 1,
						condition_id: `0x${i.toString(16).padStart(64, "0")}`,
					},
				}),
		);
		const h = harness(rows, { closed: false });
		await runReconcileOnce(h.deps);
		expect(h.readMarketClosed).toHaveBeenCalledTimes(
			MAX_NOT_FOUND_MARKET_READS_PER_TICK,
		);
		const resolutions = h.leaf.info.mock.calls
			.map(([o]) => o as Record<string, unknown>)
			.map((o) => o.resolution);
		expect(
			resolutions.filter((r) => r === "market_budget_exhausted"),
		).toHaveLength(2);
	});
});

describe("ledger: clob_order_trades_zero final evidence (bug.5135)", () => {
	const canceled = (
		final: Record<string, unknown>,
		over: Partial<LedgerRow> = {},
	): LedgerRow =>
		row({
			status: "canceled",
			attributes: {
				size_usdc: 4.95,
				final_order_observation: final,
			},
			...over,
		});
	const zero = tradeHistoryZeroObservation("0xorder", NOW.toISOString());

	it("releases a canceled order with exact-order zero-trade evidence", () => {
		const r = canceled(zero as unknown as Record<string, unknown>);
		expect(ledgerFinalCancellationUsdc(r)).toBe(0);
		expect(isLedgerRestingOrder(r)).toBe(false);
		expect(ledgerCountedIntentUsdc(r)).toBe(0);
	});

	it.each([
		["a nonzero cost", { ...zero, filled_size_usdc: 1 }, {}],
		["another order id", { ...zero, order_id: "0xother" }, {}],
		["the get-order source", { ...zero, source: "venue_get_order" }, {}],
		[
			"the trade-history source with fill evidence",
			{ ...zero, fill_evidence: "clob_associated_trades" },
			{},
		],
		["a row with accepted shares", zero, { executed_shares: 5 }],
		[
			"a row with a recorded fill",
			zero,
			{
				attributes: {
					size_usdc: 4.95,
					filled_size_usdc: 2,
					final_order_observation: zero,
				},
			},
		],
	])("keeps the reservation for %s", (_case, final, over) => {
		const r = canceled(
			final as unknown as Record<string, unknown>,
			over as Partial<LedgerRow>,
		);
		expect(ledgerFinalCancellationUsdc(r)).toBeNull();
		expect(isLedgerRestingOrder(r)).toBe(true);
		expect(ledgerCountedIntentUsdc(r)).toBeGreaterThan(0);
	});

	function productionLedger(current: {
		shares: string | null;
		status: string;
		mode?: "live" | "paper";
		attributes?: Record<string, unknown>;
	}) {
		const writes: Record<string, unknown>[] = [];
		const warnings: string[] = [];
		const db = {
			transaction: async (run: (tx: unknown) => Promise<void>) => run(db),
			execute: async () => [],
			select: () => ({
				from: () => ({
					where: () => ({
						limit: () => {
							const rows = [
								{
									orderId: "0xorder",
									mode: current.mode ?? "live",
									price: null,
									shares: current.shares,
									feesUsdc: null,
									attributes: current.attributes ?? { size_usdc: 4.95 },
									status: current.status,
								},
							];
							return Object.assign(Promise.resolve(rows), {
								for: async () => rows,
							});
						},
					}),
				}),
			}),
			update: () => ({
				set: (patch: Record<string, unknown>) => ({
					where: (cond?: unknown) => {
						writes.push(patch);
						const condParams = cond
							? new PgDialect().sqlToQuery(cond as SQL).params
							: [];
						const mismatch = condParams.some(
							(p) =>
								typeof p === "string" && p.startsWith("0x") && p !== "0xorder",
						);
						const sharesNum = Number(current.shares ?? 0);
						const rawFilled = current.attributes?.filled_size_usdc;
						const filledNum =
							rawFilled === undefined || rawFilled === null
								? 0
								: Number(rawFilled);
						const finalSet =
							(current.mode ?? "live") === "paper" &&
							current.status !== "filled" &&
							Number.isFinite(filledNum) &&
							filledNum >= 0 &&
							Number.isFinite(sharesNum) &&
							sharesNum >= 0 &&
							filledNum > 0 === sharesNum > 0;
						return Object.assign(Promise.resolve(undefined), {
							returning: async () =>
								mismatch
									? []
									: [
											{
												mode: current.mode ?? "live",
												status:
													current.status === "filled" ? "filled" : "canceled",
												shares: current.shares ?? "0",
												rawFilled: rawFilled ?? null,
												finalSet,
												execMs: 1,
											},
										],
						});
					},
				}),
			}),
		};
		const ledger = createOrderLedger({
			db: db as unknown as Parameters<typeof createOrderLedger>[0]["db"],
			makerReadConcurrency: 1,
			readDb: db as unknown as Parameters<
				typeof createOrderLedger
			>[0]["readDb"],
			hotDb: db as unknown as Parameters<typeof createOrderLedger>[0]["hotDb"],
			logger: {
				info() {},
				warn(_meta: unknown, msg?: string) {
					if (msg) warnings.push(msg);
				},
				error() {},
				debug() {},
				child() {
					return this;
				},
			} as never,
			resolveExecutionMode: async () => "live",
		});
		return { ledger, writes, warnings };
	}

	it("updateStatus persists the zero-trade final observation", async () => {
		const { ledger, writes } = productionLedger({
			shares: null,
			status: "open",
		});
		await ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "canceled",
			filled_size_usdc: 0,
			reason: "not_found_closed_market",
			final_order_observation: zero,
		});
		expect(writes).toHaveLength(1);
		expect(writes[0]?.status).toBe("canceled");
	});

	it("updateStatus refuses zero-trade evidence over accepted shares", async () => {
		const { ledger, writes } = productionLedger({
			shares: "5",
			status: "partial",
		});
		await expect(
			ledger.updateStatus({
				client_order_id: "coid-1",
				order_id: "0xorder",
				status: "canceled",
				filled_size_usdc: 0,
				final_order_observation: zero,
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		expect(writes).toHaveLength(0);
	});

	it("updateStatus accepts a paper not_found resolution at the saved partial fill", async () => {
		const { ledger, writes } = productionLedger({
			shares: "2",
			status: "partial",
			mode: "paper",
			attributes: { size_usdc: 4.95, filled_size_usdc: 1.98 },
		});
		await ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "canceled",
			filled_size_usdc: 1.98,
			total_shares: 2,
			fill_price: 0.99,
			realized_fill_source: "paper_order_receipt",
			reason: "not_found_closed_market",
			final_order_observation: {
				source: "venue_get_order",
				order_id: "0xorder",
				status: "canceled",
				filled_size_usdc: 1.98,
				observed_at: NOW.toISOString(),
				fill_evidence: "paper_order_receipt",
			},
		});
		expect(writes).toHaveLength(1);
	});

	it("updateStatus accepts paper_simulator_lost evidence on paper and refuses it on live (bug.5201)", async () => {
		const input = {
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "canceled" as const,
			filled_size_usdc: 1.98,
			total_shares: 2,
			fill_price: 0.99,
			realized_fill_source: "paper_order_receipt" as const,
			reason: "paper_simulator_lost",
			final_order_observation: {
				source: "paper_simulator_lost" as const,
				order_id: "0xorder",
				status: "canceled" as const,
				filled_size_usdc: 1.98,
				observed_at: NOW.toISOString(),
				fill_evidence: "paper_order_receipt" as const,
				issued_boot: "0123456789ab",
				current_boot: "ba9876543210",
			},
		};
		const paper = productionLedger({
			shares: "2",
			status: "partial",
			mode: "paper",
			attributes: { size_usdc: 4.95, filled_size_usdc: 1.98 },
		});
		await paper.ledger.updateStatus(input);
		expect(paper.writes).toHaveLength(1);
		const live = productionLedger({
			shares: "2",
			status: "partial",
			mode: "live",
			attributes: { size_usdc: 4.95, filled_size_usdc: 1.98 },
		});
		await expect(live.ledger.updateStatus(input)).rejects.toThrow(
			"ledger_final_accounting_unconfirmed",
		);
	});

	it("updateStatus accepts read_unavailable evidence on paper, refuses it on live, and drops the recovery block (bug.5262)", async () => {
		const input = {
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "canceled" as const,
			filled_size_usdc: 1.98,
			total_shares: 2,
			fill_price: 0.99,
			realized_fill_source: "paper_order_receipt" as const,
			reason: "paper_read_unavailable",
			final_order_observation: {
				source: "read_unavailable" as const,
				order_id: "0xorder",
				status: "canceled" as const,
				filled_size_usdc: 1.98,
				observed_at: NOW.toISOString(),
				fill_evidence: "paper_order_receipt" as const,
				unreadable_passes: 10,
			},
		};
		const paper = productionLedger({
			shares: "2",
			status: "partial",
			mode: "paper",
			attributes: {
				size_usdc: 4.95,
				filled_size_usdc: 1.98,
				maker_recovery: { state: "blocked_open_or_unreadable", attempts: 10 },
			},
		});
		await paper.ledger.updateStatus(input);
		expect(paper.writes).toHaveLength(1);
		// The settling write removes the block before it merges the new evidence.
		expect(renderedPatchSql(paper.writes[0]).attrSql).toContain(
			"- 'maker_recovery'",
		);
		const live = productionLedger({
			shares: "2",
			status: "partial",
			mode: "live",
			attributes: { size_usdc: 4.95, filled_size_usdc: 1.98 },
		});
		await expect(live.ledger.updateStatus(input)).rejects.toThrow(
			"ledger_final_accounting_unconfirmed",
		);
		const settled = row({
			mode: "paper",
			status: "canceled",
			executed_shares: 2,
			attributes: {
				size_usdc: 4.95,
				filled_size_usdc: 1.98,
				final_order_observation: input.final_order_observation,
			},
		});
		expect(ledgerFinalCancellationUsdc(settled)).toBe(1.98);
		expect(
			ledgerFinalCancellationUsdc({ ...settled, mode: "live" }),
		).toBeNull();
		const dialect = new PgDialect();
		expect(dialect.sqlToQuery(finalCancellationProven).sql).toContain(
			"'read_unavailable'",
		);
	});

	it("a non-terminal status write keeps the recovery block (bug.5262)", async () => {
		const open = productionLedger({
			shares: null,
			status: "open",
			mode: "paper",
			attributes: {
				size_usdc: 4.95,
				maker_recovery: { state: "blocked_open_or_unreadable", attempts: 10 },
			},
		});
		await open.ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "open",
			filled_size_usdc: 0,
			reason: "reconcile_open",
		});
		expect(renderedPatchSql(open.writes[0]).attrSql).not.toContain(
			"maker_recovery",
		);
	});

	// b5b43c1bb (task.1791071063), ported for story.5039: quantities compare at the
	// numeric(…, 8) precision the column persists, never as raw binary floats.
	it("accepts an authenticated replay whose native shares round to the persisted value", async () => {
		const { ledger, writes } = productionLedger({
			shares: "4.00000001",
			status: "filled",
			attributes: {
				size_usdc: 5,
				filled_size_usdc: 2.25,
				realized_fill_source: "clob_associated_trades",
			},
		});
		await ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "filled",
			total_shares: 4.000000006,
			filled_size_usdc: 2.25,
			fill_price: 2.25 / 4.000000006,
			realized_fill_source: "clob_associated_trades",
		});
		expect(writes).toHaveLength(1);
	});

	it("still refuses a replay whose shares differ at the persisted precision", async () => {
		const { ledger, writes } = productionLedger({
			shares: "4.00000001",
			status: "filled",
			attributes: {
				size_usdc: 5,
				filled_size_usdc: 2.25,
				realized_fill_source: "clob_associated_trades",
			},
		});
		await expect(
			ledger.updateStatus({
				client_order_id: "coid-1",
				order_id: "0xorder",
				status: "filled",
				total_shares: 4,
				filled_size_usdc: 2.25,
				fill_price: 2.25 / 4,
				realized_fill_source: "clob_associated_trades",
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		expect(writes).toHaveLength(0);
	});

	it("accepts a replay whose cost differs from the saved cost only in its last bits (story.5039)", async () => {
		const { ledger, writes } = productionLedger({
			shares: "4.00000000",
			status: "filled",
			attributes: {
				size_usdc: 5,
				filled_size_usdc: 2.25,
				realized_fill_source: "clob_associated_trades",
			},
		});
		const cost = 2.2500000000000004; // the same fills summed in another order
		await ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "filled",
			total_shares: 4,
			filled_size_usdc: cost,
			fill_price: cost / 4,
			realized_fill_source: "clob_associated_trades",
		});
		expect(writes).toHaveLength(1);
	});

	function renderedPatchSql(patch: Record<string, unknown> | undefined): {
		statusSql: string;
		attrSql: string;
		attrParams: unknown[];
	} {
		const dialect = new PgDialect();
		const statusSql = patch?.status
			? typeof patch.status === "string"
				? patch.status
				: dialect.sqlToQuery(patch.status as SQL).sql
			: "";
		const attrQuery = patch?.attributes
			? dialect.sqlToQuery(patch.attributes as SQL)
			: { sql: "", params: [] };
		return {
			statusSql,
			attrSql: attrQuery.sql,
			attrParams: attrQuery.params,
		};
	}

	it("markCanceled records VenueCancelFinalObservation for paper confirmed_cancel only, guarding mismatch/filled/incoherent/live (bug.5136)", async () => {
		const observedAt = NOW.toISOString();
		const paper = productionLedger({
			shares: null,
			status: "open",
			mode: "paper",
		});
		await paper.ledger.markCanceled({
			client_order_id: "coid-1",
			reason: "quote_replaced",
			confirmed_cancel: { order_id: "0xorder", observed_at: observedAt },
		});
		expect(paper.writes).toHaveLength(1);
		const paperSql = renderedPatchSql(paper.writes[0]);
		expect(paperSql.statusSql).toContain("= 'filled'");
		expect(paperSql.statusSql).toContain("ELSE 'canceled'");
		expect(paperSql.attrSql).toContain("'final_order_observation'");
		expect(paperSql.attrSql).toContain("'venue_cancel'");
		expect(paperSql.attrSql).toContain("'paper_order_receipt'");
		expect(paperSql.attrSql).toContain(`"mode" = 'paper'`);
		expect(paperSql.attrSql).toContain(`"status" <> 'filled'`);
		expect(paperSql.attrParams).toContain(
			JSON.stringify({ reason: "quote_replaced" }),
		);
		expect(paperSql.attrParams).toContain("0xorder");
		expect(paperSql.attrParams).toContain(observedAt);
		expect(paper.warnings).toEqual([]);

		const paperRow = row({
			mode: "paper",
			status: "canceled",
			executed_shares: 0,
			attributes: {
				size_usdc: 4.95,
				reason: "quote_replaced",
				final_order_observation: {
					source: "venue_cancel",
					order_id: "0xorder",
					status: "canceled",
					filled_size_usdc: 0,
					observed_at: observedAt,
					fill_evidence: "paper_order_receipt",
				},
			},
		});
		expect(isLedgerRestingOrder(paperRow)).toBe(false);
		expect(ledgerFinalCancellationUsdc(paperRow)).toBe(0);
		expect(ledgerCountedIntentUsdc(paperRow)).toBe(0);

		await expect(
			paper.ledger.markCanceled({
				client_order_id: "coid-1",
				reason: "quote_replaced",
				confirmed_cancel: { order_id: "0xother", observed_at: observedAt },
			}),
		).rejects.toThrow("ledger_receipt_order_identity_mismatch");

		// Incoherent paper state (shares > 0 with filled_size_usdc = 0) warns and skips final_order_observation
		const incoherent = productionLedger({
			shares: "5",
			status: "partial",
			mode: "paper",
			attributes: { size_usdc: 4.95, filled_size_usdc: 0 },
		});
		await incoherent.ledger.markCanceled({
			client_order_id: "coid-1",
			reason: "quote_replaced",
			confirmed_cancel: { order_id: "0xorder", observed_at: observedAt },
		});
		expect(incoherent.warnings).toEqual([
			"markCanceled: paper cancel final observation skipped due to incoherent fill state",
		]);

		const live = productionLedger({
			shares: null,
			status: "open",
			mode: "live",
		});
		await live.ledger.markCanceled({
			client_order_id: "coid-1",
			reason: "quote_replaced",
			confirmed_cancel: { order_id: "0xorder", observed_at: observedAt },
		});
		expect(live.warnings).toEqual([]);
		expect(
			isLedgerRestingOrder(
				row({
					mode: "live",
					status: "canceled",
					attributes: {
						size_usdc: 4.95,
						final_order_observation: {
							source: "venue_cancel",
							order_id: "0xorder",
							status: "canceled",
							filled_size_usdc: 0,
							observed_at: observedAt,
							fill_evidence: "paper_order_receipt",
						},
					},
				}),
			),
		).toBe(true);

		const filled = productionLedger({
			shares: "5",
			status: "filled",
			mode: "paper",
			attributes: { size_usdc: 4.95, filled_size_usdc: 4.95 },
		});
		await filled.ledger.markCanceled({
			client_order_id: "coid-1",
			reason: "quote_replaced",
			confirmed_cancel: { order_id: "0xorder", observed_at: observedAt },
		});
		expect(filled.warnings).toEqual([]);
	});

	it("runReconcileOnce resolves live canceled rows with settled maker_cancel_ack even while market is open (bug.5136)", async () => {
		const settledAckAt = new Date(NOW.getTime() - 45_000).toISOString();
		const settledRow = row({
			status: "canceled",
			updated_at: new Date(NOW.getTime() - 45_000),
			attributes: {
				size_usdc: 4.95,
				condition_id: COND,
				maker_cancel_ack: {
					source: "venue_cancel_ack",
					billing_account_id: "acct-1",
					mode: "live",
					order_id: "0xorder",
					observed_at: settledAckAt,
				},
			},
		});
		const hOpen = harness([settledRow], { closed: false });
		await runReconcileOnce(hOpen.deps);
		expect(hOpen.readMarketClosed).not.toHaveBeenCalled();
		expect(hOpen.updateStatus).toHaveBeenCalledExactlyOnceWith({
			client_order_id: "coid-1",
			order_id: "0xorder",
			status: "canceled",
			filled_size_usdc: 0,
			reason: "not_found_cancel_ack_settled",
			final_order_observation: tradeHistoryZeroObservation(
				"0xorder",
				NOW.toISOString(),
			),
		});

		const freshAckRow = row({
			status: "canceled",
			updated_at: new Date(NOW.getTime() - 5_000),
			attributes: {
				size_usdc: 4.95,
				condition_id: COND,
				maker_cancel_ack: {
					source: "venue_cancel_ack",
					billing_account_id: "acct-1",
					mode: "live",
					order_id: "0xorder",
					observed_at: new Date(NOW.getTime() - 5_000).toISOString(),
				},
			},
		});
		const hFresh = harness([freshAckRow], { closed: false });
		await runReconcileOnce(hFresh.deps);
		expect(hFresh.readMarketClosed).toHaveBeenCalledWith(COND);
		expect(hFresh.updateStatus).not.toHaveBeenCalled();
	});
});

describe("order reconciler: settled-cancel-ack rows resolve from one batched trade read per account+market (task.1791071252)", () => {
	const cond = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
	const ackRow = (
		id: string,
		over: {
			acct?: string;
			condition?: string;
			createdAt?: string;
			ageMs?: number;
		} = {},
	) => {
		const acct = over.acct ?? "acct-1";
		const ackAt = new Date(NOW.getTime() - (over.ageMs ?? 45_000));
		return row({
			client_order_id: `coid-${id}`,
			order_id: `0x${id}`,
			billing_account_id: acct,
			status: "canceled",
			created_at: new Date(over.createdAt ?? "2026-12-12T22:00:00Z"),
			updated_at: ackAt,
			attributes: {
				size_usdc: 4.95,
				condition_id: over.condition ?? COND,
				maker_cancel_ack: {
					source: "venue_cancel_ack",
					billing_account_id: acct,
					mode: "live",
					order_id: `0x${id}`,
					observed_at: ackAt.toISOString(),
				},
			},
		});
	};
	const zero = (orderId: string): BatchOrderTradeFillsResult => ({
		status: "ok",
		fills: fills({ orderId }),
	});
	const batchOf = (
		h: ReturnType<typeof harness>,
		impl: (
			acct: string,
			ids: readonly string[],
		) => Promise<ReadonlyMap<string, BatchOrderTradeFillsResult>>,
	) => {
		const batch = vi.fn(
			async (acct: string, ids: readonly string[], _q: unknown) =>
				impl(acct, ids),
		);
		(
			h.deps as unknown as { getOrdersTradesForTenant: typeof batch }
		).getOrdersTradesForTenant = batch;
		return batch;
	};
	const allZero = async (_a: string, ids: readonly string[]) =>
		new Map(ids.map((id) => [id, zero(id)] as const));
	const written = (h: ReturnType<typeof harness>) =>
		h.updateStatus.mock.calls.map(([i]) => i.client_order_id).sort();

	it("one read names every settled-ack order of the account on the market, from the earliest placement; each resolves canceled with zero-trade evidence", async () => {
		const h = harness(
			[
				ackRow("a", { createdAt: "2026-12-12T22:00:00Z" }),
				ackRow("b", { createdAt: "2026-12-12T20:00:00Z" }),
				ackRow("c", { createdAt: "2026-12-12T23:00:00Z" }),
				ackRow("fresh", { ageMs: 5_000 }), // not settled: never named
				ackRow("other-market", { condition: cond(2) }),
				ackRow("other-acct", { acct: "acct-2" }),
			],
			{ closed: false },
		);
		const batch = batchOf(h, allZero);
		await runReconcileOnce(h.deps);
		const calls = batch.mock.calls.map(([a, ids, q]) => [
			a,
			[...ids].sort(),
			q,
		]);
		expect(calls).toHaveLength(3);
		expect(calls).toContainEqual([
			"acct-1",
			["0xa", "0xb", "0xc"],
			{
				market: COND,
				afterSec: Math.floor(Date.parse("2026-12-12T20:00:00Z") / 1000) - 300,
			},
		]);
		expect(h.getOrderTradesForTenant).not.toHaveBeenCalled();
		expect(h.readMarketClosed).toHaveBeenCalledWith(COND); // the unsettled row only
		expect(written(h)).toEqual([
			"coid-a",
			"coid-b",
			"coid-c",
			"coid-other-acct",
			"coid-other-market",
		]);
		expect(h.updateStatus).toHaveBeenCalledWith({
			client_order_id: "coid-b",
			order_id: "0xb",
			status: "canceled",
			filled_size_usdc: 0,
			reason: "not_found_cancel_ack_settled",
			final_order_observation: tradeHistoryZeroObservation(
				"0xb",
				NOW.toISOString(),
			),
		});
	});

	it("a backlog on one market clears in one tick with one venue read, not one read per order", async () => {
		const h = harness(
			Array.from({ length: 60 }, (_, i) => ackRow(String(i).padStart(3, "0"))),
		);
		const batch = batchOf(h, allZero);
		await runReconcileOnce(h.deps);
		expect(batch).toHaveBeenCalledTimes(1);
		expect(h.updateStatus).toHaveBeenCalledTimes(60);
		expect(MAX_NOT_FOUND_RESOLUTIONS_PER_TICK).toBeLessThan(60);
	});

	it("an order with attributed trades resolves filled; the others in the read still resolve canceled", async () => {
		const h = harness([ackRow("a"), ackRow("b")]);
		batchOf(h, async (_a, ids) => {
			const m = new Map<string, BatchOrderTradeFillsResult>();
			for (const id of ids)
				m.set(
					id,
					id === "0xa"
						? {
								status: "ok",
								fills: fills({
									orderId: id,
									filledShares: 3,
									filledUsdc: 1.5,
									fillPrice: 0.5,
									tradeIds: ["t1"],
								}),
							}
						: zero(id),
				);
			return m;
		});
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				client_order_id: "coid-a",
				status: "filled",
				filled_size_usdc: 1.5,
				total_shares: 3,
				realized_fill_source: "clob_associated_trades",
			}),
		);
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				client_order_id: "coid-b",
				status: "canceled",
			}),
		);
	});

	it("a failed batch read falls back to the single-order read; nothing resolves from the failure itself", async () => {
		const h = harness([ackRow("a"), ackRow("b")]);
		const batch = batchOf(h, async () => {
			throw new Error("page cap");
		});
		await runReconcileOnce(h.deps);
		expect(h.getOrderTradesForTenant).toHaveBeenCalledTimes(2);
		expect(batch).toHaveBeenCalledTimes(1);
		// Single reads answer zero for the harness default order id only: identity mismatch keeps both.
		expect(h.updateStatus).not.toHaveBeenCalled();
	});

	it("a failed batch read then an unreadable single read keeps every reservation", async () => {
		const h = harness([ackRow("a")], {
			trades: async () => {
				throw new Error("unreadable");
			},
		});
		batchOf(h, async () => {
			throw new Error("incomplete");
		});
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).not.toHaveBeenCalled();
		expect(JSON.stringify(h.leaf.info.mock.calls)).toContain(
			"trades_unreadable",
		);
	});

	it("an unattributable or missing order in the batch is never a zero; it falls back and stays reserved when unreadable", async () => {
		const h = harness([ackRow("a"), ackRow("b"), ackRow("c")], {
			trades: async () => {
				throw new Error("unattributable");
			},
		});
		batchOf(h, async (_a, ids) => {
			const m = new Map<string, BatchOrderTradeFillsResult>();
			for (const id of ids) {
				if (id === "0xa") m.set(id, { status: "unattributable", orderId: id });
				else if (id === "0xb") m.set(id, zero("0xother")); // identity mismatch
				// 0xc absent from the map
			}
			return m;
		});
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).not.toHaveBeenCalled();
		expect(h.getOrderTradesForTenant).toHaveBeenCalledTimes(3);
	});

	it("bounds batched reads per tick; rows beyond it keep their reservation and say budget_exhausted", async () => {
		const n = MAX_NOT_FOUND_BATCH_READS_PER_TICK + 1;
		const h = harness(
			Array.from({ length: n }, (_, i) =>
				ackRow(String(i).padStart(3, "0"), { condition: cond(i + 1) }),
			),
		);
		const batch = batchOf(h, allZero);
		await runReconcileOnce(h.deps);
		expect(batch).toHaveBeenCalledTimes(MAX_NOT_FOUND_BATCH_READS_PER_TICK);
		expect(h.updateStatus).toHaveBeenCalledTimes(
			MAX_NOT_FOUND_BATCH_READS_PER_TICK,
		);
		expect(JSON.stringify(h.leaf.info.mock.calls)).toContain(
			"budget_exhausted",
		);
	});

	it("an order with no usable placement time makes the whole read unbounded (no afterSec)", async () => {
		const bad = ackRow("bad");
		bad.created_at = new Date(Number.NaN);
		const h = harness([ackRow("a"), bad]);
		const batch = batchOf(h, allZero);
		await runReconcileOnce(h.deps);
		expect(batch).toHaveBeenCalledTimes(1);
		expect(batch.mock.calls[0]?.[2]).toEqual({ market: COND });
	});

	it("names at most MAX_NOT_FOUND_BATCH_ORDERS orders per read; the rest fall back to the single read", async () => {
		const n = MAX_NOT_FOUND_BATCH_ORDERS + 5;
		const h = harness(
			Array.from({ length: n }, (_, i) => ackRow(String(i).padStart(4, "0"))),
		);
		const batch = batchOf(h, allZero);
		await runReconcileOnce(h.deps);
		expect(batch).toHaveBeenCalledTimes(1);
		expect(batch.mock.calls[0]?.[1]).toHaveLength(MAX_NOT_FOUND_BATCH_ORDERS);
		// The 5 beyond the cap fall back to single reads; the harness single read answers a
		// different order id, so they stay reserved (never resolved from the batch's silence).
		expect(h.getOrderTradesForTenant).toHaveBeenCalledTimes(5);
		expect(h.updateStatus).toHaveBeenCalledTimes(MAX_NOT_FOUND_BATCH_ORDERS);
	});

	it("a failed batch read then a complete single read of the same order still resolves it, and a paper or other-mode row never joins a batch", async () => {
		const paper = ackRow("paper");
		paper.mode = "paper";
		const h = harness([ackRow("a"), paper], {
			trades: async () => fills({ orderId: "0xa" }),
		});
		const batch = batchOf(h, async () => {
			throw new Error("incomplete");
		});
		await runReconcileOnce(h.deps);
		expect(batch).toHaveBeenCalledTimes(1);
		expect(batch.mock.calls[0]?.[1]).toEqual(["0xa"]);
		expect(written(h)).toContain("coid-a");
	});

	it("without the batch dep the single-order read still serves settled-ack rows", async () => {
		const h = harness([ackRow("a")], {
			trades: async () => fills({ orderId: "0xa" }),
		});
		await runReconcileOnce(h.deps);
		expect(h.getOrderTradesForTenant).toHaveBeenCalledTimes(1);
		expect(written(h)).toEqual(["coid-a"]);
	});
});
