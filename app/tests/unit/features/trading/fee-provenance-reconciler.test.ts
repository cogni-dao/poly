// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import type {
	BatchOrderTradeFillsResult,
	GetOrderResult,
	LoggerPort,
	OrderTradeFills,
} from "@cogni/poly-market-provider";
import { FillAccountingPendingError } from "@cogni/poly-market-provider/adapters/polymarket";
import { describe, expect, it, vi } from "vitest";
import { createFeeProvenanceReconciler } from "@/features/trading/fee-provenance-reconciler";
import type {
	LiveFillMissingFeeProvenanceRow,
	OrderLedger,
	RecordLiveFillFeeProvenanceOutcome,
} from "@/features/trading/order-ledger.types";
import { EVENT_NAMES } from "@/shared/observability/events";

const COND_1 = `0x${"a".repeat(64)}`;
const COND_2 = `0x${"b".repeat(64)}`;

function makeRow(
	overrides: Partial<LiveFillMissingFeeProvenanceRow> = {},
): LiveFillMissingFeeProvenanceRow {
	const t = new Date("2026-12-16T10:00:00.000Z");
	return {
		billing_account_id: "acct-1",
		target_id: "target-1",
		fill_id: "fill-1",
		client_order_id: "coid-1",
		order_id: "ord-1",
		market_id: `prediction-market:polymarket:${COND_1}`,
		shares: 10,
		price: 0.5,
		fees_usdc: null,
		observed_at: t,
		created_at: new Date(t.getTime() - 10_000),
		attributes: { condition_id: COND_1, token_id: "123", side: "BUY" },
		attempts: 0,
		transient_failures: 0,
		...overrides,
	};
}

function makeLogger() {
	const warns: Array<Record<string, unknown>> = [];
	const infos: Array<Record<string, unknown>> = [];
	const errors: Array<Record<string, unknown>> = [];
	const debugs: Array<Record<string, unknown>> = [];
	const logger: LoggerPort = {
		info: (obj) => infos.push(obj as Record<string, unknown>),
		warn: (obj) => warns.push(obj as Record<string, unknown>),
		error: (obj) => errors.push(obj as Record<string, unknown>),
		debug: (obj) => debugs.push(obj as Record<string, unknown>),
		child: () => logger,
	};
	return { logger, warns, infos, errors, debugs };
}

describe("createFeeProvenanceReconciler (bug.5162)", () => {
	it("heals maker and non-maker fills in one market batch and preserves rotation cursor", async () => {
		const rowMaker = makeRow({
			client_order_id: "coid-m",
			order_id: "ord-m",
			shares: 5,
		});
		const rowTaker = makeRow({
			client_order_id: "coid-t",
			order_id: "ord-t",
			fill_id: "fill-2",
			shares: 4,
		});
		const listMissing = vi
			.fn()
			.mockResolvedValueOnce({
				rows: [rowMaker, rowTaker],
				nextAccountCursor: "acct-1",
			})
			.mockResolvedValueOnce({ rows: [], nextAccountCursor: null });
		const recordProvenance = vi
			.fn()
			.mockResolvedValueOnce(
				"stamped_maker" satisfies RecordLiveFillFeeProvenanceOutcome,
			)
			.mockResolvedValueOnce(
				"stamped_non_maker" satisfies RecordLiveFillFeeProvenanceOutcome,
			);
		const recordRetry = vi.fn();
		const ledger = {
			listLiveFillsMissingFeeProvenance: listMissing,
			recordLiveFillFeeProvenance: recordProvenance,
			recordLiveFillFeeProvenanceRetry: recordRetry,
		} as unknown as OrderLedger;

		const getOrdersTradesForTenant = vi.fn().mockResolvedValue(
			new Map<string, BatchOrderTradeFillsResult>([
				[
					"ord-m",
					{
						status: "ok",
						fills: {
							orderId: "ord-m",
							filledShares: 5,
							filledUsdc: 2.5,
							fillPrice: 0.5,
							tradeIds: ["t-1"],
							executionRole: "maker",
						},
					},
				],
				[
					"ord-t",
					{
						status: "ok",
						fills: {
							orderId: "ord-t",
							filledShares: 4,
							filledUsdc: 2,
							fillPrice: 0.5,
							tradeIds: ["t-2"],
							executionRole: "taker",
						},
					},
				],
			]),
		);

		const { logger, infos } = makeLogger();
		const reconciler = createFeeProvenanceReconciler({
			ledger,
			getOrdersTradesForTenant,
			getOrderForTenant: vi.fn(),
			logger,
		});

		const first = await reconciler.runTick();
		expect(first.scannedRows).toBe(2);
		expect(first.marketTradeCalls).toBe(1);
		expect(first.stampedMaker).toBe(1);
		expect(first.stampedNonMaker).toBe(1);
		expect(recordRetry).not.toHaveBeenCalled();
		expect(
			infos.some(
				(l) => l.event === EVENT_NAMES.POLY_FEE_PROVENANCE_RECONCILE_TICK,
			),
		).toBe(true);

		const second = await reconciler.runTick();
		expect(listMissing).toHaveBeenLastCalledWith(
			expect.objectContaining({ afterBillingAccountId: "acct-1" }),
		);
		expect(second.scannedRows).toBe(0);
	});

	it("isolates no_connection accounts in memory for 15 minutes with zero DB retry writes", async () => {
		let nowMs = Date.parse("2026-12-16T12:00:00.000Z");
		const rowNoConn1 = makeRow({
			billing_account_id: "acct-off",
			client_order_id: "c1",
			order_id: "o1",
		});
		const rowNoConn2 = makeRow({
			billing_account_id: "acct-off",
			client_order_id: "c2",
			order_id: "o2",
			market_id: `prediction-market:polymarket:${COND_2}`,
			attributes: { condition_id: COND_2 },
		});
		const rowGood = makeRow({
			billing_account_id: "acct-ok",
			client_order_id: "c3",
			order_id: "o3",
			shares: 6,
		});

		const listMissing = vi
			.fn()
			.mockResolvedValueOnce({
				rows: [rowNoConn1, rowNoConn2, rowGood],
				nextAccountCursor: "acct-ok",
			})
			.mockResolvedValueOnce({ rows: [], nextAccountCursor: null });
		const recordProvenance = vi.fn().mockResolvedValue("stamped_maker");
		const recordRetry = vi.fn();
		const ledger = {
			listLiveFillsMissingFeeProvenance: listMissing,
			recordLiveFillFeeProvenance: recordProvenance,
			recordLiveFillFeeProvenanceRetry: recordRetry,
		} as unknown as OrderLedger;

		const noConnErr = Object.assign(new Error("wallet missing"), {
			code: "not_authorized",
			reason: "no_connection",
		});
		const getOrdersTradesForTenant = vi
			.fn()
			.mockRejectedValueOnce(noConnErr)
			.mockResolvedValueOnce(
				new Map<string, BatchOrderTradeFillsResult>([
					[
						"o3",
						{
							status: "ok",
							fills: {
								orderId: "o3",
								filledShares: 6,
								filledUsdc: 3,
								fillPrice: 0.5,
								tradeIds: ["t-good"],
								executionRole: "maker",
							},
						},
					],
				]),
			);

		const { logger } = makeLogger();
		const reconciler = createFeeProvenanceReconciler({
			ledger,
			getOrdersTradesForTenant,
			getOrderForTenant: vi.fn(),
			logger,
			now: () => new Date(nowMs),
		});

		const s1 = await reconciler.runTick();
		expect(s1.noConnectionAccounts).toBe(1);
		expect(s1.stampedMaker).toBe(1);
		// Second market for acct-off must not even be called within the same tick.
		expect(getOrdersTradesForTenant).toHaveBeenCalledTimes(2);
		expect(recordRetry).not.toHaveBeenCalled();

		// During 15-min cooldown, acct-off is excluded from SQL scan.
		nowMs += 10 * 60_000;
		await reconciler.runTick();
		expect(listMissing).toHaveBeenLastCalledWith(
			expect.objectContaining({ excludeAccountIds: ["acct-off"] }),
		);

		// Once 15 min expires, acct-off is eligible again.
		nowMs += 6 * 60_000;
		await reconciler.runTick();
		expect(listMissing).toHaveBeenLastCalledWith(
			expect.objectContaining({ excludeAccountIds: [] }),
		);
	});

	it("separates transient errors from permanent 8-attempt exhaustion", async () => {
		const row = makeRow({ attempts: 7, transient_failures: 3 });
		const ledger = {
			listLiveFillsMissingFeeProvenance: vi
				.fn()
				.mockResolvedValue({ rows: [row], nextAccountCursor: null }),
			recordLiveFillFeeProvenance: vi
				.fn()
				.mockResolvedValue("skipped_mismatch"),
			recordLiveFillFeeProvenanceRetry: vi
				.fn()
				.mockResolvedValueOnce({
					applied: true,
					exhausted: false,
					attempts: 7,
					transientFailures: 4,
				})
				.mockResolvedValueOnce({
					applied: true,
					exhausted: true,
					attempts: 8,
					transientFailures: 4,
				}),
		} as unknown as OrderLedger;

		const getOrdersTradesForTenant = vi
			.fn()
			.mockRejectedValueOnce(new Error("HTTP 429 rate limited"))
			.mockResolvedValueOnce(
				new Map<string, BatchOrderTradeFillsResult>([
					[
						row.order_id,
						{
							status: "ok",
							fills: {
								orderId: row.order_id,
								filledShares: 99,
								filledUsdc: 49.5,
								fillPrice: 0.5,
								tradeIds: ["t-mismatch"],
								executionRole: "maker",
							},
						},
					],
				]),
			);

		const { logger, warns } = makeLogger();
		const reconciler = createFeeProvenanceReconciler({
			ledger,
			getOrdersTradesForTenant,
			getOrderForTenant: vi.fn(),
			logger,
		});

		const t1 = await reconciler.runTick();
		expect(t1.transientRetries).toBe(1);
		expect(t1.permanentRetries).toBe(0);
		expect(ledger.recordLiveFillFeeProvenanceRetry).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				permanentBudget: false,
				reason: "clob_transient_error",
			}),
		);

		const t2 = await reconciler.runTick();
		expect(t2.skippedMismatch).toBe(1);
		expect(t2.permanentRetries).toBe(1);
		expect(t2.exhaustedCount).toBe(1);
		expect(ledger.recordLiveFillFeeProvenanceRetry).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				permanentBudget: true,
				reason: "shares_mismatch",
			}),
		);
		expect(
			warns.some((w) => w.event === EVENT_NAMES.POLY_FEE_PROVENANCE_EXHAUSTED),
		).toBe(true);
	});

	it("isolates page-cap batches per order, shares bounded <=10/tick getOrder cap across missing conditionId and page caps", async () => {
		const rBatch1 = makeRow({
			client_order_id: "cb1",
			order_id: "ob1",
			shares: 3,
		});
		const rBatch2 = makeRow({
			client_order_id: "cb2",
			order_id: "ob2",
			shares: 4,
		});
		const rMissingCond = makeRow({
			client_order_id: "cmc1",
			order_id: "omc1",
			market_id: "non-hex-market",
			attributes: {},
			shares: 2,
		});

		const ledger = {
			listLiveFillsMissingFeeProvenance: vi.fn().mockResolvedValue({
				rows: [rBatch1, rBatch2, rMissingCond],
				nextAccountCursor: null,
			}),
			recordLiveFillFeeProvenance: vi.fn().mockResolvedValue("stamped_maker"),
			recordLiveFillFeeProvenanceRetry: vi.fn().mockResolvedValue({
				applied: true,
				exhausted: false,
				attempts: 1,
				transientFailures: 0,
			}),
		} as unknown as OrderLedger;

		const pageCapErr = new FillAccountingPendingError(
			"batch(2)",
			"PolymarketClobAdapter.getOrderFillsFromTrades: page cap 10 reached for batch(2)",
		);
		const getOrdersTradesForTenant = vi.fn().mockRejectedValueOnce(pageCapErr);
		const getOrderFillsFromTradesForTenant = vi
			.fn()
			.mockResolvedValueOnce({
				orderId: "ob1",
				filledShares: 3,
				filledUsdc: 1.5,
				fillPrice: 0.5,
				tradeIds: ["t-b1"],
				executionRole: "maker",
			} satisfies OrderTradeFills)
			.mockRejectedValueOnce(
				new FillAccountingPendingError(
					"ob2",
					"PolymarketClobAdapter.getOrderFillsFromTrades: page cap 10 reached for ob2",
				),
			);

		const getOrderForTenant = vi
			.fn()
			.mockResolvedValueOnce({ status: "not_found" } satisfies GetOrderResult)
			.mockResolvedValueOnce({
				found: {
					order_id: "omc1",
					client_order_id: "cmc1",
					status: "filled",
					filled_size_usdc: 1,
					total_shares: 2,
					fill_price: 0.5,
					submitted_at: "2026-12-16T10:00:00.000Z",
					attributes: {
						realizedFillSource: "clob_associated_trades",
						venueFillRole: "maker",
						realizedTradeIds: ["t-mc1"],
					},
				},
			} satisfies GetOrderResult);

		const { logger } = makeLogger();
		const reconciler = createFeeProvenanceReconciler({
			ledger,
			getOrdersTradesForTenant,
			getOrderFillsFromTradesForTenant,
			getOrderForTenant,
			logger,
		});

		const res = await reconciler.runTick();
		// ob1 healed from tighter isolated afterSec; ob2 fell back to getOrder -> not_found -> permanent retry;
		// omc1 had missing conditionId -> shared getOrder fallback -> found with provenance -> stamped!
		expect(res.stampedMaker).toBe(2);
		expect(res.permanentRetries).toBe(1);
		expect(res.getOrderFallbacks).toBe(2);
		expect(ledger.recordLiveFillFeeProvenanceRetry).toHaveBeenCalledWith(
			expect.objectContaining({
				clientOrderId: "cb2",
				permanentBudget: true,
				reason: "page_cap_order_not_found",
			}),
		);
	});

	it("aborts cleanly mid-tick when shouldContinue becomes false and enforces getOrder fallback cap", async () => {
		const missingCondRows = Array.from({ length: 12 }, (_, idx) =>
			makeRow({
				client_order_id: `cmc-${idx}`,
				order_id: `omc-${idx}`,
				market_id: "bad-market",
				attributes: {},
			}),
		);
		const ledger = {
			listLiveFillsMissingFeeProvenance: vi
				.fn()
				.mockResolvedValue({ rows: missingCondRows, nextAccountCursor: null }),
			recordLiveFillFeeProvenance: vi.fn(),
			recordLiveFillFeeProvenanceRetry: vi.fn().mockResolvedValue({
				applied: true,
				exhausted: false,
				attempts: 1,
				transientFailures: 0,
			}),
		} as unknown as OrderLedger;
		const getOrderForTenant = vi
			.fn()
			.mockResolvedValue({ status: "not_found" });
		const { logger } = makeLogger();

		const capReconciler = createFeeProvenanceReconciler({
			ledger,
			getOrdersTradesForTenant: vi.fn(),
			getOrderForTenant,
			logger,
			maxGetOrderFallbacksPerTick: 10,
		});
		const capRes = await capReconciler.runTick();
		expect(capRes.getOrderFallbacks).toBe(10);
		expect(capRes.deferredOverBudget).toBe(2);

		let allow = true;
		const abortReconciler = createFeeProvenanceReconciler({
			ledger,
			getOrdersTradesForTenant: vi.fn(),
			getOrderForTenant: vi.fn(async () => {
				allow = false;
				return { status: "not_found" };
			}),
			logger,
			shouldContinue: () => allow,
		});
		const abortRes = await abortReconciler.runTick();
		expect(abortRes.aborted).toBe(true);
		expect(abortRes.getOrderFallbacks).toBe(1);
	});
});
