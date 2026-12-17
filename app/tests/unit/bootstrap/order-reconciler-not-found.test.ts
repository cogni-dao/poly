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

import type { OrderTradeFills } from "@cogni/poly-market-provider";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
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
						limit: async () => [
							{
								orderId: "0xorder",
								mode: current.mode ?? "live",
								price: null,
								shares: current.shares,
								feesUsdc: null,
								attributes: current.attributes ?? { size_usdc: 4.95 },
								status: current.status,
							},
						],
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

describe("order reconciler: delayed matched accounting (bug.5167)", () => {
	const pending = (orderId = "0xorder", matchedShares = 5) =>
		Object.assign(new Error("awaiting tape"), {
			name: "FillAccountingPendingError",
			code: "fill_accounting_pending",
			orderId,
			matchedShares,
			limitPrice: 0.7,
		});
	it("timestamps a delayed tape increase on return and retains it through confirmation and cost correction", async () => {
		const base = NOW.getTime();
		let now = base;
		const marker = {
			billingAccountId: "acct-1",
			mode: "live",
			conditionId: COND,
			tokenId: "111",
			orderId: "0xorder",
			clientOrderId: "coid-1",
			matchedShares: 2,
			limitPrice: 0.7,
			firstPositiveAtMs: base - 20_000,
			latestMatchedIncreaseAtMs: base - 10_000,
		};
		let release!: () => void;
		let started!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const reading = new Promise<void>((resolve) => {
			started = resolve;
		});
		const h = harness(
			[
				row({
					status: "canceled",
					attributes: { ...row().attributes, fill_accounting_pending: marker },
				}),
			],
			{
				trades: async () => {
					started();
					await blocked;
					return fills({
						filledShares: 5,
						filledUsdc: 3,
						fillPrice: 0.6,
						tradeIds: ["t"],
					});
				},
			},
		);
		h.deps.clock = () => new Date(now);
		h.getOrderForTenant.mockRejectedValue(
			Object.assign(pending("0xorder", 2), { venueStatus: "filled" }),
		);
		const running = runReconcileOnce(h.deps);
		await reading;
		now = base + 20_000;
		release();
		await running;
		const increases = h.updateStatus.mock.calls
			.map(([update]) => update)
			.filter(
				(update) =>
					(update.fill_accounting_pending as typeof marker | undefined)
						?.matchedShares === 5,
			);
		expect(increases).toHaveLength(2);
		for (const update of increases)
			expect(update).toMatchObject({
				fill_accounting_pending: {
					matchedShares: 5,
					firstPositiveAtMs: base - 20_000,
					latestMatchedIncreaseAtMs: base + 20_000,
				},
			});
		const savedMarker = increases.at(-1)?.fill_accounting_pending;
		// A fresh reconciler restores the persisted observation rather than starting
		// another pause when the order agrees or its equal-share cost changes.
		for (const [offset, cost] of [
			[21_000, 3],
			[22_000, 3.1],
			[60_000, 3.1],
		] as const) {
			const restored = harness(
				[
					row({
						status: "canceled",
						attributes: {
							...row().attributes,
							fill_accounting_pending: savedMarker,
							filled_size_usdc: 3,
						},
					}),
				],
				{
					trades: async () =>
						fills({
							filledShares: 5,
							filledUsdc: cost,
							fillPrice: cost / 5,
							tradeIds: ["t"],
						}),
				},
			);
			restored.deps.clock = () => new Date(base + offset);
			restored.getOrderForTenant.mockRejectedValue(
				Object.assign(pending(), { venueStatus: "filled" }),
			);
			await runReconcileOnce(restored.deps);
			const completed = restored.updateStatus.mock.calls.at(-1)?.[0];
			expect(completed).toMatchObject({
				status: "filled",
				filled_size_usdc: cost,
				fill_accounting_resolution: {
					expectedPending: {
						firstPositiveAtMs: base - 20_000,
						latestMatchedIncreaseAtMs: base + 20_000,
					},
				},
			});
			const resolution = completed?.fill_accounting_resolution as
				| { expectedPending: typeof marker }
				| undefined;
			expect(
				(resolution?.expectedPending.latestMatchedIncreaseAtMs ?? 0) + 30_000,
			).toBe(base + 50_000);
		}
	});
	it("requires tape agreement with current authoritative quantity as well as the historical floor", async () => {
		const marker = {
			billingAccountId: "acct-1",
			mode: "live",
			conditionId: COND,
			tokenId: "111",
			orderId: "0xorder",
			clientOrderId: "coid-1",
			matchedShares: 10000,
			limitPrice: 0.7,
			firstPositiveAtMs: NOW.getTime() - 20_000,
			latestMatchedIncreaseAtMs: NOW.getTime() - 10_000,
		};
		const shares = 10000.000009;
		const h = harness(
			[
				row({
					status: "canceled",
					attributes: { ...row().attributes, fill_accounting_pending: marker },
				}),
			],
			{
				trades: async () =>
					fills({
						filledShares: shares,
						filledUsdc: shares * 0.6,
						fillPrice: 0.6,
						tradeIds: ["t"],
					}),
			},
		);
		h.getOrderForTenant.mockRejectedValue(
			Object.assign(pending("0xorder", 9999.999991), { venueStatus: "filled" }),
		);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
			status: "canceled",
			total_shares: shares,
			fill_accounting_pending: { matchedShares: 10000 },
		});
		expect(
			h.updateStatus.mock.calls.every(
				([update]) => update.fill_accounting_resolution === undefined,
			),
		).toBe(true);
	});
	it.each(["open", "partial", "pending"] as const)(
		"cancels the %s slot on authenticated terminal quantity, retains subsets, and resolves exact tape",
		async (status) => {
			let indexedShares = 2;
			const h = harness([row({ status })], {
				trades: async () =>
					fills({
						filledShares: indexedShares,
						filledUsdc: indexedShares * 0.6,
						fillPrice: 0.6,
						tradeIds: ["trade"],
					}),
			});
			h.getOrderForTenant.mockRejectedValue(
				Object.assign(pending(), { venueStatus: "filled" }),
			);
			await runReconcileOnce(h.deps);
			expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
				status: "canceled",
				fill_accounting_pending: {
					matchedShares: 5,
					nonRestingObservedAtMs: NOW.getTime(),
				},
			});
			expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
				status: "canceled",
				total_shares: 2,
				fill_accounting_pending: { matchedShares: 5 },
			});
			expect(
				h.updateStatus.mock.calls.every(
					([update]) => update.fill_accounting_resolution === undefined,
				),
			).toBe(true);
			indexedShares = 5;
			h.updateStatus.mockClear();
			await runReconcileOnce(h.deps);
			expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
				status: "canceled",
				fill_accounting_pending: { matchedShares: 5 },
			});
			expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
				status: "filled",
				total_shares: 5,
				fill_accounting_resolution: {
					matchedShares: 5,
					complete: true,
					expectedPending: { orderId: "0xorder", matchedShares: 5 },
				},
			});
			expect(
				h.updateStatus.mock.calls.filter(
					([update]) => update.fill_accounting_resolution !== undefined,
				),
			).toHaveLength(1);
		},
	);
	it.each(["canceled", "filled"] as const)(
		"retains newer resting ownership over a saved %s status when accounting is pending",
		async (status) => {
			const h = harness([row({ status })], {
				trades: async () =>
					fills({
						filledShares: 5,
						filledUsdc: 3,
						fillPrice: 0.6,
						tradeIds: ["trade"],
					}),
			});
			h.getOrderForTenant.mockRejectedValue(
				Object.assign(pending(), { venueStatus: "partial" }),
			);
			await runReconcileOnce(h.deps);
			expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
				status: "partial",
				total_shares: 5,
				fill_accounting_pending: {
					matchedShares: 5,
					restingObservedAtMs: NOW.getTime(),
				},
			});
			expect(
				h.updateStatus.mock.calls.every(
					([update]) => update.fill_accounting_resolution === undefined,
				),
			).toBe(true);
		},
	);
	it("recovers pre-marker canceled fills by exact order, including a partial without a dropped-poll warning, and retries cumulative totals", async () => {
		// Four complete buys and one canceled partial. Discovery and accounting
		// must not depend on the session having emitted a dropped-poll warning.
		const executions = [
			{ shares: 5, cost: 1.15 },
			{ shares: 5, cost: 1.1 },
			{ shares: 5, cost: 1 },
			{ shares: 5, cost: 1.05 },
			{ shares: 2.592593, cost: 1.892593 },
		];
		const rows = executions.map((_, index) =>
			row({
				status: "canceled",
				client_order_id: `legacy-client-${index}`,
				order_id: `legacy-order-${index}`,
				attributes: {
					...row().attributes,
					token_id: index === 4 ? "opposing-token" : "111",
					limit_price: index === 4 ? 0.73 : 0.23,
				},
			}),
		);
		const h = harness(rows, { closed: false });
		h.deps.getOrderForTenant = vi.fn(async (_account, orderId) => {
			const index = rows.findIndex((entry) => entry.order_id === orderId);
			const execution = executions[index];
			if (!execution) throw new Error("unexpected order");
			throw Object.assign(pending(orderId, execution.shares), {
				venueStatus: index === 4 ? "canceled" : "filled",
			});
		});
		h.deps.getOrderTradesForTenant = vi.fn(async (_account, orderId) => {
			const index = rows.findIndex((entry) => entry.order_id === orderId);
			const execution = executions[index];
			if (!execution) throw new Error("unexpected order");
			return fills({
				orderId,
				filledShares: execution.shares,
				filledUsdc: execution.cost,
				fillPrice: execution.cost / execution.shares,
				tradeIds: [`trade-${index}`],
				executionRole: "maker",
			});
		});
		// Replaying a stale page must submit the same per-order cumulative
		// accounting, never an added delta or another order's execution.
		for (let attempt = 0; attempt < 2; attempt++) {
			h.updateStatus.mockClear();
			await runReconcileOnce(h.deps);
			const completed = h.updateStatus.mock.calls
				.map(([update]) => update)
				.filter((update) => update.fill_accounting_resolution !== undefined);
			expect(completed).toHaveLength(5);
			for (const [index, execution] of executions.entries()) {
				expect(completed[index]).toMatchObject({
					client_order_id: `legacy-client-${index}`,
					order_id: `legacy-order-${index}`,
					status: "filled",
					total_shares: execution.shares,
					filled_size_usdc: execution.cost,
					realized_fill_source: "clob_associated_trades",
					venue_fill_role: "maker",
					fill_accounting_resolution: {
						matchedShares: execution.shares,
						complete: true,
						expectedPending: { orderId: `legacy-order-${index}` },
					},
				});
				expect(h.deps.getOrderTradesForTenant).toHaveBeenCalledWith(
					"acct-1",
					`legacy-order-${index}`,
					{
						market: COND,
						afterSec:
							Math.floor(Date.parse("2026-12-12T22:00:00Z") / 1000) - 300,
					},
				);
			}
			expect(
				completed
					.slice(0, 4)
					.reduce((sum, update) => sum + Number(update.total_shares), 0),
			).toBe(20);
			expect(
				completed
					.slice(0, 4)
					.reduce((sum, update) => sum + Number(update.filled_size_usdc), 0),
			).toBeCloseTo(4.3, 6);
			expect(20 - Number(completed[4]?.total_shares)).toBeCloseTo(17.407407, 6);
		}
		expect(h.readMarketClosed).not.toHaveBeenCalled();
	});
	it.each([0, 2, 5, 6])(
		"retains the five-share floor while %s shares are indexed",
		async (shares) => {
			const h = harness([row({ status: "canceled" })], {
				closed: false,
				trades: async () =>
					fills({
						filledShares: shares,
						filledUsdc: shares * 0.6,
						fillPrice: shares ? 0.6 : null,
						tradeIds: shares ? ["trade"] : [],
					}),
			});
			h.getOrderForTenant.mockRejectedValue(
				Object.assign(pending(), { venueStatus: "canceled" }),
			);
			await runReconcileOnce(h.deps);
			expect(h.readMarketClosed).not.toHaveBeenCalled();
			expect(h.getOrderTradesForTenant).toHaveBeenCalledWith(
				"acct-1",
				"0xorder",
				expect.objectContaining({ market: COND }),
			);
			expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
				status: "canceled",
				fill_accounting_pending: {
					matchedShares: 5,
					limitPrice: 0.7,
					orderId: "0xorder",
					tokenId: "111",
				},
			});
			const last = h.updateStatus.mock.calls.at(-1)?.[0];
			if (shares === 5)
				expect(last).toMatchObject({
					status: "filled",
					total_shares: 5,
					fill_accounting_resolution: expect.objectContaining({
						matchedShares: 5,
						complete: true,
					}),
				});
			else {
				expect(last).toMatchObject({
					status: "canceled",
					fill_accounting_pending: { matchedShares: Math.max(5, shares) },
				});
				expect(last).not.toHaveProperty("fill_accounting_resolution");
			}
		},
	);
	it("shares the existing resolution budget across pending accounting rows", async () => {
		const rows = Array.from(
			{ length: MAX_NOT_FOUND_RESOLUTIONS_PER_TICK + 2 },
			(_, index) =>
				row({
					status: "canceled",
					client_order_id: `client-${index}`,
					order_id: `order-${index}`,
				}),
		);
		const h = harness(rows);
		h.deps.getOrderForTenant = vi.fn(async (_account, orderId) => {
			throw pending(orderId);
		});
		let availableReads = MAX_NOT_FOUND_RESOLUTIONS_PER_TICK;
		let readBudgetExceeded = false;
		h.deps.getOrderTradesForTenant = vi.fn(async (_account, orderId) => {
			if (availableReads === 0) {
				readBudgetExceeded = true;
				throw new Error("trade read budget exceeded");
			}
			availableReads--;
			return fills({
				orderId,
				filledShares: 5,
				filledUsdc: 3.5,
				fillPrice: 0.7,
			});
		});
		await runReconcileOnce(h.deps);
		expect(readBudgetExceeded).toBe(false);
		expect(h.deps.ledger.markSynced).toHaveBeenCalledBefore(
			h.deps.ledger.markReconcileAttempted,
		);
		const writes = h.updateStatus.mock.calls.map(([update]) => update);
		for (const [index, order] of rows.entries()) {
			const orderWrites = writes.filter(
				(write) => write.client_order_id === order.client_order_id,
			);
			expect(orderWrites).toContainEqual(
				expect.objectContaining({ fill_accounting_pending: expect.anything() }),
			);
			if (index < MAX_NOT_FOUND_RESOLUTIONS_PER_TICK)
				expect(orderWrites).toContainEqual(
					expect.objectContaining({ filled_size_usdc: 3.5, total_shares: 5 }),
				);
			else
				expect(orderWrites).not.toContainEqual(
					expect.objectContaining({ filled_size_usdc: 3.5 }),
				);
		}
		expect(h.deps.ledger.markReconcileAttempted).toHaveBeenCalledWith(
			rows
				.slice(0, MAX_NOT_FOUND_RESOLUTIONS_PER_TICK)
				.map((r) => r.client_order_id),
		);
		// Model the next oldest-attempt-first scan. Incomplete early rows
		// cannot consume all history reads again before the deferred rows.
		rows.unshift(...rows.splice(MAX_NOT_FOUND_RESOLUTIONS_PER_TICK));
		availableReads = MAX_NOT_FOUND_RESOLUTIONS_PER_TICK;
		h.updateStatus.mockClear();
		await runReconcileOnce(h.deps);
		for (const order of rows.slice(0, 2))
			expect(h.updateStatus).toHaveBeenCalledWith(
				expect.objectContaining({
					client_order_id: order.client_order_id,
					filled_size_usdc: 3.5,
				}),
			);
	});

	it("rejects mismatched pending-error order identity before reading tape", async () => {
		const h = harness([row({ status: "canceled" })]);
		h.getOrderForTenant.mockRejectedValue(pending("another-order"));
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).not.toHaveBeenCalled();
		expect(h.getOrderTradesForTenant).not.toHaveBeenCalled();
	});
	it.each([
		{ closed: false, conflict: false },
		{ closed: null, conflict: false },
		{ closed: true, conflict: false },
		{ closed: true, conflict: true },
	])(
		"credits exact tape and releases only with finality (closed=$closed conflict=$conflict)",
		async ({ closed, conflict }) => {
			const marker = {
				billingAccountId: "acct-1",
				mode: "live",
				conditionId: COND,
				tokenId: "111",
				orderId: "0xorder",
				clientOrderId: "coid-1",
				matchedShares: 5,
				limitPrice: 0.7,
				firstPositiveAtMs: NOW.getTime() - 20_000,
				latestMatchedIncreaseAtMs: NOW.getTime() - 10_000,
				...(conflict ? { quantityConflict: true } : {}),
			};
			const h = harness(
				[
					row({
						status: "canceled",
						attributes: {
							...row().attributes,
							fill_accounting_pending: marker,
						},
					}),
				],
				{
					closed,
					trades: async () =>
						fills({
							filledShares: 5,
							filledUsdc: 3,
							fillPrice: 0.6,
							tradeIds: ["trade"],
						}),
				},
			);
			await runReconcileOnce(h.deps);
			const last = h.updateStatus.mock.calls.at(-1)?.[0];
			expect(last).toMatchObject({
				status: closed && !conflict ? "filled" : "canceled",
				filled_size_usdc: 3,
				total_shares: 5,
			});
			if (!closed || conflict) {
				expect(last).toHaveProperty("fill_accounting_pending", marker);
				expect(last).not.toHaveProperty("fill_accounting_resolution");
			} else
				expect(last).toHaveProperty("fill_accounting_resolution", {
					matchedShares: 5,
					complete: true,
					expectedPending: marker,
				});
		},
	);
	it("persists conflict when fresh order quantity is below the known floor", async () => {
		const marker = {
			billingAccountId: "acct-1",
			mode: "live",
			conditionId: COND,
			tokenId: "111",
			orderId: "0xorder",
			clientOrderId: "coid-1",
			matchedShares: 5,
			limitPrice: 0.7,
			firstPositiveAtMs: NOW.getTime() - 20_000,
			latestMatchedIncreaseAtMs: NOW.getTime() - 10_000,
		};
		const h = harness(
			[
				row({
					status: "canceled",
					attributes: { ...row().attributes, fill_accounting_pending: marker },
				}),
			],
			{
				trades: async () =>
					fills({
						filledShares: 5,
						filledUsdc: 3,
						fillPrice: 0.6,
						tradeIds: ["trade"],
					}),
			},
		);
		h.getOrderForTenant.mockRejectedValue(pending("0xorder", 2));
		await runReconcileOnce(h.deps);
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
			status: "canceled",
			fill_accounting_pending: { matchedShares: 5, quantityConflict: true },
		});
	});

	it("cannot route a restarted matched marker through zero-execution release", async () => {
		const marker = {
			billingAccountId: "acct-1",
			mode: "live",
			conditionId: COND,
			tokenId: "111",
			orderId: "0xorder",
			clientOrderId: "coid-1",
			matchedShares: 5,
			limitPrice: 0.7,
			firstPositiveAtMs: NOW.getTime() - 20_000,
			latestMatchedIncreaseAtMs: NOW.getTime() - 10_000,
		};
		const h = harness([
			row({
				status: "canceled",
				attributes: { ...row().attributes, fill_accounting_pending: marker },
			}),
		]);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus).toHaveBeenCalledWith(
			expect.objectContaining({
				status: "canceled",
				fill_accounting_pending: marker,
			}),
		);
		expect(h.readMarketClosed).toHaveBeenCalledWith(COND);
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).not.toHaveProperty(
			"fill_accounting_resolution",
		);
	});
	it.each([
		[null, "live"],
		[5, "live"],
		[7, "live"],
		[7, "paper"],
	] as const)(
		"advances successful terminal quantity from floor %s before resolving in %s",
		async (floor, mode) => {
			const marker = {
				billingAccountId: "acct-1",
				mode,
				conditionId: COND,
				tokenId: "111",
				orderId: "0xorder",
				clientOrderId: "coid-1",
				matchedShares: floor,
				limitPrice: 0.7,
				firstPositiveAtMs: floor === null ? null : NOW.getTime() - 20_000,
				latestMatchedIncreaseAtMs:
					floor === null ? null : NOW.getTime() - 10_000,
			};
			const h = harness([
				row({
					mode,
					status: "canceled",
					attributes: { ...row().attributes, fill_accounting_pending: marker },
				}),
			]);
			h.deps.getOrderForTenant = vi.fn(async () => ({
				found: {
					order_id: "0xorder",
					client_order_id: "coid-1",
					status: "filled" as const,
					total_shares: 7,
					fill_price: 0.6,
					filled_size_usdc: 4.2,
					submitted_at: NOW.toISOString(),
					attributes:
						mode === "paper"
							? {}
							: { realizedFillSource: "clob_associated_trades" as const },
				},
			}));
			await runReconcileOnce(h.deps);
			expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
				status: "filled",
				fill_accounting_resolution: {
					matchedShares: 7,
					expectedPending: {
						matchedShares: 7,
						firstPositiveAtMs:
							floor === null ? NOW.getTime() : marker.firstPositiveAtMs,
						latestMatchedIncreaseAtMs:
							floor === 7 ? marker.latestMatchedIncreaseAtMs : NOW.getTime(),
					},
				},
			});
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
	it("credits authenticated shares below the durable floor without clearing protection", async () => {
		const marker = {
			...unknownZeroMarker(),
			matchedShares: 5,
			firstPositiveAtMs: 1000,
			latestMatchedIncreaseAtMs: 1000,
		};
		const h = harness([
			row({
				status: "canceled",
				attributes: { ...row().attributes, fill_accounting_pending: marker },
			}),
		]);
		h.deps.getOrderForTenant = vi.fn(async () => ({
			found: {
				order_id: "0xorder",
				client_order_id: "coid-1",
				status: "filled" as const,
				total_shares: 2,
				fill_price: 0.33,
				filled_size_usdc: 0.66,
				submitted_at: NOW.toISOString(),
				attributes: { realizedFillSource: "clob_associated_trades" as const },
			},
		}));
		await runReconcileOnce(h.deps);
		const write = h.updateStatus.mock.calls.at(-1)?.[0];
		expect(write).toMatchObject({
			status: "partial",
			total_shares: 2,
			filled_size_usdc: 0.66,
			fill_accounting_pending: { matchedShares: 5, quantityConflict: true },
		});
		expect(write).not.toHaveProperty("fill_accounting_resolution");
	});
	it("advances partial receipt protection without asking to resolve the canceled slot", async () => {
		const marker = {
			billingAccountId: "acct-1",
			mode: "live",
			conditionId: COND,
			tokenId: "111",
			orderId: "0xorder",
			clientOrderId: "coid-1",
			matchedShares: 5,
			limitPrice: 0.7,
			firstPositiveAtMs: NOW.getTime() - 20_000,
			latestMatchedIncreaseAtMs: NOW.getTime() - 10_000,
		};
		const h = harness([
			row({
				status: "canceled",
				attributes: { ...row().attributes, fill_accounting_pending: marker },
			}),
		]);
		h.deps.getOrderForTenant = vi.fn(async () => ({
			found: {
				order_id: "0xorder",
				client_order_id: "coid-1",
				status: "partial" as const,
				total_shares: 7,
				fill_price: 0.6,
				filled_size_usdc: 4.2,
				submitted_at: NOW.toISOString(),
				attributes: { realizedFillSource: "clob_associated_trades" as const },
			},
		}));
		await runReconcileOnce(h.deps);
		expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
			status: "partial",
			fill_accounting_pending: {
				matchedShares: 7,
				latestMatchedIncreaseAtMs: NOW.getTime(),
			},
		});
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
			status: "partial",
			filled_size_usdc: 4.2,
			fill_price: 0.6,
			total_shares: 7,
		});
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).not.toHaveProperty(
			"fill_accounting_resolution",
		);
	});
	it("resolves genuinely newer positive accounting on an already-filled order", async () => {
		const marker = {
			billingAccountId: "acct-1",
			mode: "live",
			conditionId: COND,
			tokenId: "111",
			orderId: "0xorder",
			clientOrderId: "coid-1",
			matchedShares: 7,
			limitPrice: 0.7,
			firstPositiveAtMs: NOW.getTime() - 20_000,
			latestMatchedIncreaseAtMs: NOW.getTime() - 10_000,
		};
		const h = harness(
			[
				row({
					status: "filled",
					executed_shares: 5,
					attributes: {
						...row().attributes,
						filled_size_usdc: 3,
						realized_fill_source: "clob_associated_trades",
						fill_accounting_pending: marker,
					},
				}),
			],
			{
				trades: async () =>
					fills({
						filledShares: 7,
						filledUsdc: 4.2,
						fillPrice: 0.6,
						tradeIds: ["t1", "t2"],
					}),
			},
		);
		await runReconcileOnce(h.deps);
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
			status: "filled",
			total_shares: 7,
			fill_accounting_resolution: {
				matchedShares: 7,
				complete: true,
				expectedPending: marker,
			},
		});
		expect(
			h.updateStatus.mock.calls.every(([update]) => update.status === "filled"),
		).toBe(true);
	});
	it.each(["open", "partial"] as const)(
		"keeps %s accounting markers non-terminal even when exact tape is available",
		async (status) => {
			const h = harness([row({ status })], {
				trades: async () =>
					fills({
						filledShares: 5,
						filledUsdc: 3,
						fillPrice: 0.6,
						tradeIds: ["t1"],
					}),
			});
			h.getOrderForTenant.mockRejectedValue(pending());
			await runReconcileOnce(h.deps);
			expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
				status,
				total_shares: 5,
				fill_accounting_pending: { matchedShares: 5 },
			});
			expect(
				h.updateStatus.mock.calls.every(
					([update]) =>
						update.status === status &&
						update.fill_accounting_resolution === undefined,
				),
			).toBe(true);
		},
	);
	const unknownZeroMarker = () => ({
		billingAccountId: "acct-1",
		mode: "live" as const,
		conditionId: COND,
		tokenId: "111",
		orderId: "0xorder",
		clientOrderId: "coid-1",
		matchedShares: null,
		limitPrice: 0.7,
		firstPositiveAtMs: null,
		latestMatchedIncreaseAtMs: null,
	});
	it.each(["not_found", "canceled_zero"] as const)(
		"clears an unknown marker through gated exhaustive zero proof after %s",
		async (answer) => {
			const marker = unknownZeroMarker();
			const h = harness([
				row({
					status: "canceled",
					attributes: { ...row().attributes, fill_accounting_pending: marker },
				}),
			]);
			if (answer === "canceled_zero")
				h.deps.getOrderForTenant = vi.fn(async () => ({
					found: {
						order_id: "0xorder",
						client_order_id: "coid-1",
						status: "canceled" as const,
						filled_size_usdc: 0,
						submitted_at: NOW.toISOString(),
						attributes: { sizeMatched: "0" },
					},
				}));
			await runReconcileOnce(h.deps);
			expect(h.readMarketClosed).toHaveBeenCalledWith(COND);
			expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
				status: "canceled",
				filled_size_usdc: 0,
				total_shares: 0,
				fill_accounting_resolution: {
					matchedShares: 0,
					expectedPending: marker,
				},
				final_order_observation: {
					source: "venue_trade_history",
					fill_evidence: "clob_order_trades_zero",
				},
			});
		},
	);
	it("requires a settled cancel or closed market even after exact canceled zero", async () => {
		const marker = unknownZeroMarker();
		const h = harness(
			[
				row({
					status: "canceled",
					attributes: { ...row().attributes, fill_accounting_pending: marker },
				}),
			],
			{ closed: false },
		);
		h.deps.getOrderForTenant = vi.fn(async () => ({
			found: {
				order_id: "0xorder",
				client_order_id: "coid-1",
				status: "canceled" as const,
				filled_size_usdc: 0,
				submitted_at: NOW.toISOString(),
				attributes: { sizeMatched: "0" },
			},
		}));
		await runReconcileOnce(h.deps);
		expect(h.getOrderTradesForTenant).not.toHaveBeenCalled();
		expect(h.updateStatus).not.toHaveBeenCalled();
	});
	it.each([null, "", " ", false])(
		"never coerces malformed matched quantity %s into zero proof",
		async (quantity) => {
			const marker = unknownZeroMarker();
			const h = harness([
				row({
					status: "canceled",
					attributes: { ...row().attributes, fill_accounting_pending: marker },
				}),
			]);
			h.deps.getOrderForTenant = vi.fn(async () => ({
				found: {
					order_id: "0xorder",
					client_order_id: "coid-1",
					status: "canceled" as const,
					filled_size_usdc: 0,
					submitted_at: NOW.toISOString(),
					attributes: { sizeMatched: quantity },
				},
			}));
			await runReconcileOnce(h.deps);
			expect(h.getOrderTradesForTenant).not.toHaveBeenCalled();
			expect(
				h.updateStatus.mock.calls.some(
					([update]) => update.fill_accounting_resolution !== undefined,
				),
			).toBe(false);
		},
	);
	it("retains newer resting evidence rather than superseding it with empty tape", async () => {
		const marker = {
			...unknownZeroMarker(),
			restingObservedAtMs: NOW.getTime(),
		};
		const h = harness([
			row({
				status: "canceled",
				attributes: { ...row().attributes, fill_accounting_pending: marker },
			}),
		]);
		await runReconcileOnce(h.deps);
		expect(
			h.updateStatus.mock.calls.some(
				([update]) => update.fill_accounting_resolution !== undefined,
			),
		).toBe(false);
		expect(
			h.updateStatus.mock.calls.some(
				([update]) => update.fill_accounting_pending !== undefined,
			),
		).toBe(false);
	});
	it("keeps recovery pending if a positive marker wins the expected-token race", async () => {
		const marker = unknownZeroMarker();
		const h = harness([
			row({
				status: "canceled",
				attributes: { ...row().attributes, fill_accounting_pending: marker },
			}),
		]);
		h.updateStatus.mockRejectedValue(
			new Error("ledger_final_accounting_unconfirmed"),
		);
		await runReconcileOnce(h.deps);
		expect(h.onOrderChanged).not.toHaveBeenCalled();
		expect(resolvedLine(h)).toBeUndefined();
	});
	it.each(["error", "receipt"] as const)(
		"uses pre-I/O liveness for delayed, tied and newer terminal %s",
		async (kind) => {
			for (const offset of [1000, 2000, 3000]) {
				const base = NOW.getTime();
				let now = base + offset;
				const marker = {
					billingAccountId: "acct-1",
					mode: "live",
					conditionId: COND,
					tokenId: "111",
					orderId: "0xorder",
					clientOrderId: "coid-1",
					matchedShares: 2,
					limitPrice: 0.7,
					firstPositiveAtMs: base - 20_000,
					latestMatchedIncreaseAtMs: base - 10_000,
					restingObservedAtMs: base + 2000,
				};
				const h = harness(
					[
						row({
							status: "open",
							attributes: {
								...row().attributes,
								fill_accounting_pending: marker,
							},
						}),
					],
					{
						trades: async () =>
							fills({
								filledShares: 5,
								filledUsdc: 3,
								fillPrice: 0.6,
								tradeIds: ["t"],
							}),
					},
				);
				h.deps.clock = () => new Date(now);
				let release!: () => void;
				let started!: () => void;
				const blocked = new Promise<void>((resolve) => {
					release = resolve;
				});
				const reading = new Promise<void>((resolve) => {
					started = resolve;
				});
				h.deps.getOrderForTenant = vi.fn(async () => {
					started();
					await blocked;
					if (kind === "error")
						throw Object.assign(pending(), { venueStatus: "filled" });
					return {
						found: {
							order_id: "0xorder",
							client_order_id: "coid-1",
							status: "filled" as const,
							total_shares: 5,
							fill_price: 0.6,
							filled_size_usdc: 3,
							submitted_at: NOW.toISOString(),
							attributes: {
								realizedFillSource: "clob_associated_trades" as const,
							},
						},
					};
				});
				const running = runReconcileOnce(h.deps);
				await reading;
				now = base + 5000;
				release();
				await running;
				expect(h.updateStatus.mock.calls[0]?.[0]).toMatchObject({
					fill_accounting_pending: {
						matchedShares: 5,
						nonRestingObservedAtMs: base + offset,
						latestMatchedIncreaseAtMs: base + 5000,
					},
				});
				if (offset <= 2000)
					expect(
						h.updateStatus.mock.calls.every(
							([update]) =>
								(update.status === "open" || update.status === "partial") &&
								update.fill_accounting_resolution === undefined,
						),
					).toBe(true);
				else
					expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
						status: "filled",
						fill_accounting_resolution: { matchedShares: 5 },
					});
			}
		},
	);
	it("settles a causally newer cancel on an open market despite routine marker polling", async () => {
		const base = NOW.getTime();
		const marker = {
			...unknownZeroMarker(),
			restingObservedAtMs: base - 60_000,
			nonRestingObservedAtMs: base - 50_000,
		};
		const h = harness(
			[
				row({
					status: "canceled",
					updated_at: NOW,
					attributes: {
						...row().attributes,
						fill_accounting_pending: marker,
						maker_cancel_ack: {
							source: "venue_cancel_ack",
							billing_account_id: "acct-1",
							mode: "live",
							order_id: "0xorder",
							observed_at: new Date(base - 40_000).toISOString(),
							observation_started_at_ms: base - 50_000,
						},
					},
				}),
			],
			{ closed: false },
		);
		await runReconcileOnce(h.deps);
		expect(h.readMarketClosed).not.toHaveBeenCalled();
		expect(h.updateStatus.mock.calls.at(-1)?.[0]).toMatchObject({
			fill_accounting_resolution: { matchedShares: 0, expectedPending: marker },
		});
	});
	it("does not settle a cancel whose receipt is new but request is tied with resting", async () => {
		const base = NOW.getTime();
		const marker = {
			...unknownZeroMarker(),
			restingObservedAtMs: base - 60_000,
			nonRestingObservedAtMs: base - 50_000,
		};
		const h = harness(
			[
				row({
					status: "canceled",
					attributes: {
						...row().attributes,
						fill_accounting_pending: marker,
						maker_cancel_ack: {
							source: "venue_cancel_ack",
							billing_account_id: "acct-1",
							mode: "live",
							order_id: "0xorder",
							observed_at: new Date(base - 40_000).toISOString(),
							observation_started_at_ms: base - 60_000,
						},
					},
				}),
			],
			{ closed: false },
		);
		await runReconcileOnce(h.deps);
		expect(h.getOrderTradesForTenant).not.toHaveBeenCalled();
		expect(h.updateStatus).not.toHaveBeenCalled();
	});
});
