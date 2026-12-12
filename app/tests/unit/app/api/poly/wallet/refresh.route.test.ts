// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	refresh: vi.fn(),
	classify: vi.fn(),
	shareBalance: vi.fn(),
	ledger: {} as Record<string, unknown>,
	rows: vi.fn(),
	getOrder: vi.fn(),
	markSynced: vi.fn(),
	updateStatus: vi.fn(),
	markPosition: vi.fn(),
	invalidate: vi.fn(),
}));
vi.mock("@/app/_lib/auth/session", () => ({ getSessionUser: vi.fn() }));
vi.mock("@/bootstrap/http", () => ({
	wrapRouteHandlerWithLogging:
		(_config: unknown, handler: (...args: unknown[]) => unknown) =>
		(request: Request) =>
			handler(
				{
					log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
					reqId: "test",
				},
				request,
				{ id: "11111111-1111-4111-8111-111111111111" },
			),
}));
vi.mock("@/bootstrap/container", () => ({
	getContainer: () => ({
		serviceDb: {},
		accountsForUser: () => ({
			getOrCreateBillingAccountForUser: async () => ({
				id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			}),
		}),
		orderLedger: {
			...mocks.ledger,
			listTenantPositions: mocks.rows,
			updateStatus: (...args: unknown[]) => mocks.updateStatus(...args),
			markPositionLifecycleByAsset: mocks.markPosition,
			markSynced: mocks.markSynced,
		},
	}),
}));
vi.mock("@/bootstrap/poly-trader-wallet", () => ({
	WalletAdapterUnconfiguredError: Error,
	getPolyTraderWalletAdapter: () => ({
		getAddress: async () => `0x${"a".repeat(40)}`,
		getBalances: async () => null,
	}),
}));
vi.mock("@/bootstrap/poly-execution-venue", () => ({
	getExecutionVenueResolver: vi.fn(),
	getPaperPortfolio: vi.fn(),
	getPaperVenue: vi.fn(),
}));
vi.mock("@/bootstrap/capabilities/poly-trade-executor", () => ({
	createPolyTradeExecutorFactory: () => ({
		getPolyTradeExecutorFor: async () => ({
			getPositionShareBalance: mocks.shareBalance,
			getMarketConstraints: vi.fn(),
			getOrder: mocks.getOrder,
		}),
	}),
}));
vi.mock("@/features/trading", async () => ({
	...(await import("@/features/trading/ledger-lifecycle")),
	classifyPositionActionability: mocks.classify,
}));
vi.mock("@/features/wallet-analysis/server/trader-observation-service", () => ({
	refreshCurrentPositionsForWallet: mocks.refresh,
}));
vi.mock("@/features/wallet-analysis/server/position-balance-authority", () => ({
	createPolygonPositionBalanceBatchReader: vi.fn(),
}));
vi.mock(
	"@/features/wallet-analysis/server/wallet-balance-snapshot-service",
	() => ({ persistWalletBalanceFact: vi.fn() }),
);
vi.mock("@/features/wallet-analysis/server/wallet-analysis-service", () => ({
	invalidateWalletAnalysisCaches: mocks.invalidate,
	getExecutionSlice: async () => ({ capturedAt: null, warnings: [] }),
}));
vi.mock("@/shared/env/server-env", () => ({ serverEnv: () => ({}) }));
vi.mock("@/shared/observability", () => ({
	EVENT_NAMES: { POLY_WALLET_REFRESH_COMPLETE: "poly.wallet.refresh.complete" },
	logEvent: vi.fn(),
}));
vi.mock("@/app/api/v1/poly/wallet/_lib/dashboard-route-cache", () => ({
	invalidateDashboardRouteCaches: mocks.invalidate,
}));

import type { OrderReceipt } from "@cogni/poly-market-provider";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { NextRequest } from "next/server";
import type { Logger } from "pino";
import { createOrderLedger } from "@/features/trading/order-ledger";

// Capture the real ledger writer's accepted patches; no SQL, locks or RLS are simulated.
function receiptFixture(status = "open", shares: string | null = null) {
	const row = {
		orderId: "venue-order",
		mode: "live",
		status,
		price: shares ? "0.5" : null,
		shares,
		feesUsdc: null,
		attributes: shares
			? {
					filled_size_usdc: Number(shares) * 0.5,
					realized_fill_source: "clob_associated_trades",
				}
			: {},
	};
	const writes: Array<Record<string, unknown>> = [];
	const db = {
		transaction: async (run: (tx: unknown) => Promise<void>) => run(db),
		execute: async () => [],
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => [row] }) }),
		}),
		update: () => ({
			set: (patch: Record<string, unknown>) => ({
				where: async () => {
					writes.push(patch);
				},
			}),
		}),
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
	const logger = { warn: vi.fn(), child: () => logger };
	const ledger = createOrderLedger({
		db,
		logger: logger as unknown as Logger,
		resolveExecutionMode: async () => "live",
	});
	mocks.ledger = ledger as unknown as Record<string, unknown>;
	mocks.updateStatus.mockImplementation(ledger.updateStatus);
	mocks.rows.mockResolvedValue([
		{
			client_order_id: "client",
			order_id: "venue-order",
			status,
			filled_size_usdc: shares ? Number(shares) * 0.5 : 0,
			attributes: {
				token_id: "123",
				side: "BUY",
				filled_size_usdc: shares ? Number(shares) * 0.5 : 0,
			},
		},
	]);
	return writes;
}
function receipt(patch: Partial<OrderReceipt> = {}): OrderReceipt {
	return {
		order_id: "venue-order",
		client_order_id: "venue-order",
		status: "filled",
		filled_size_usdc: 5,
		total_shares: 10,
		fill_price: 0.5,
		fees_usdc: 0.01,
		submitted_at: "2026-12-11T00:00:00Z",
		attributes: { realizedFillSource: "clob_associated_trades" },
		...patch,
	};
}
function attributes(patch: Record<string, unknown>) {
	const params = new PgDialect().sqlToQuery(patch.attributes as SQL).params;
	return JSON.parse(
		params.find((p) => typeof p === "string" && p.startsWith("{")) as string,
	);
}
async function refresh() {
	const response = await POST(
		new NextRequest("http://localhost/api/v1/poly/wallet/refresh", {
			method: "POST",
		}),
	);
	expect(response.status).toBe(200);
	return response.json();
}

import { POST } from "@/app/api/v1/poly/wallet/refresh/route";

describe("explicit refresh deferred inventory", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.ledger = {};
		mocks.updateStatus.mockReset();
		mocks.rows.mockResolvedValue([
			{
				client_order_id: "o",
				order_id: null,
				status: "filled",
				filled_size_usdc: 4,
				position_lifecycle: null,
				attributes: {
					token_id: "123",
					filled_size_usdc: 4,
					side: "BUY",
					size_usdc: 4,
				},
			},
		]);
	});
	it("classifies a real exposed ledger fixture after a complete generation", async () => {
		mocks.refresh.mockResolvedValue({
			positions: [{ asset: "123", size: 8, currentValue: 4 }],
			positionRows: 1,
			complete: true,
			stalePositionRowsDeactivated: 0,
			stalePositionRowsPreserved: 0,
		});
		mocks.classify.mockResolvedValue({
			kind: "data_api_current",
			currentValueUsdc: 4,
		});
		const result = await POST(
			new NextRequest("http://localhost/api/v1/poly/wallet/refresh", {
				method: "POST",
			}),
		);
		const body = await result.json();
		expect(result.status).toBe(200);
		expect(body.warnings).toEqual([]);
		expect(mocks.classify).toHaveBeenCalledTimes(1);
		expect(mocks.updateStatus).not.toHaveBeenCalled();
	});

	it.each(["floor", "capacity"])(
		"does no actionability RPCs for repeated %s-deferred refreshes",
		async (deferred) => {
			mocks.refresh.mockResolvedValue({
				positions: [],
				positionRows: 0,
				complete: false,
				deferred,
				originalAsOf: "2026-10-03T10:00:00Z",
				stalePositionRowsDeactivated: 0,
				stalePositionRowsPreserved: 0,
			});
			for (let n = 0; n < 2; n += 1) {
				const result = await POST(
					new NextRequest("http://localhost/api/v1/poly/wallet/refresh", {
						method: "POST",
					}),
				);
				expect(result.status).toBe(200);
				const body = await result.json();
				expect(body.warnings).not.toContainEqual(
					expect.objectContaining({ code: "ledger_refresh_unavailable" }),
				);
				expect(body.warnings).toContainEqual(
					expect.objectContaining({
						code: "positions_reconciliation_partial",
						message: expect.stringContaining("deferred"),
					}),
				);
			}
			expect(mocks.classify).not.toHaveBeenCalled();
			expect(mocks.shareBalance).not.toHaveBeenCalled();
			expect(mocks.updateStatus).not.toHaveBeenCalled();
			expect(mocks.markPosition).not.toHaveBeenCalled();
			expect(mocks.invalidate).toHaveBeenCalled();
		},
	);
});

describe("refresh authenticated cumulative receipts", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.updateStatus.mockReset();
		mocks.refresh.mockResolvedValue({
			positions: [],
			positionRows: 0,
			complete: false,
		});
	});
	it.each(["filled", "partial", "canceled"] as const)(
		"persists valid %s execution with full accounting",
		async (status) => {
			const writes = receiptFixture("partial", "4");
			mocks.getOrder.mockResolvedValue({ found: receipt({ status }) });
			const body = await refresh();
			expect(body.warnings).not.toContainEqual(
				expect.objectContaining({ code: "order_refresh_partial" }),
			);
			expect(writes).toHaveLength(1);
			expect(writes[0]).toMatchObject({
				orderId: "venue-order",
				status,
				shares: "10",
				price: "0.5",
				feesUsdc: "0.01",
			});
			expect(attributes(writes[0] ?? {})).toMatchObject({
				filled_size_usdc: 5,
				realized_fill_source: "clob_associated_trades",
			});
			if (status === "canceled")
				expect(attributes(writes[0] ?? {})).toMatchObject({
					final_order_observation: {
						filled_size_usdc: 5,
						fill_evidence: "clob_associated_trades",
					},
				});
		},
	);
	it.each([
		["missing shares", { total_shares: undefined }],
		["incoherent cost", { filled_size_usdc: 4 }],
		["wrong order", { order_id: "other" }],
		["untrusted source", { attributes: { realizedFillSource: "unknown" } }],
		["partial cancel missing source", { status: "canceled", attributes: {} }],
	] satisfies Array<[string, Partial<OrderReceipt>]>)(
		"refuses %s without execution writes",
		async (_name, patch) => {
			const writes = receiptFixture();
			mocks.getOrder.mockResolvedValue({ found: receipt(patch) });
			const body = await refresh();
			expect(body.warnings).toContainEqual(
				expect.objectContaining({ code: "order_refresh_partial" }),
			);
			expect(writes).toEqual([]);
		},
	);
	it("keeps acquisition cost while Data API marks change and still closes chain-zero holdings", async () => {
		const writes = receiptFixture("filled", "10");
		mocks.refresh.mockResolvedValue({
			positions: [{ asset: "123", size: 10, currentValue: 9 }],
			positionRows: 1,
			complete: true,
		});
		for (const mark of [9, 2]) {
			mocks.classify.mockResolvedValue({
				kind: "data_api_current",
				currentValueUsdc: mark,
			});
			const body = await refresh();
			expect(body.warnings).toEqual([]);
		}
		expect(writes).toEqual([]);
		mocks.classify.mockResolvedValue({ kind: "onchain_zero" });
		mocks.markPosition.mockResolvedValue(1);
		await refresh();
		expect(mocks.markPosition).toHaveBeenCalledWith(
			expect.objectContaining({ token_id: "123", lifecycle: "closed" }),
		);
	});
	it("records explicit zero cancellation without fabricating a fill", async () => {
		const writes = receiptFixture();
		mocks.getOrder.mockResolvedValue({
			found: receipt({
				status: "canceled",
				total_shares: 0,
				filled_size_usdc: 0,
				fill_price: undefined,
				fees_usdc: undefined,
				attributes: { sizeMatched: 0 },
			}),
		});
		const body = await refresh();
		expect(body.warnings).not.toContainEqual(
			expect.objectContaining({ code: "order_refresh_partial" }),
		);
		expect(writes[0]).toMatchObject({ status: "canceled" });
		expect(attributes(writes[0] ?? {})).toMatchObject({
			final_order_observation: {
				filled_size_usdc: 0,
				fill_evidence: "explicit_zero_size_matched",
			},
		});
		expect(writes[0]).not.toHaveProperty("shares");
	});
	it("leaves missing venue orders unresolved", async () => {
		const writes = receiptFixture();
		mocks.getOrder.mockResolvedValue({ not_found: true });
		await refresh();
		expect(writes).toEqual([]);
		expect(mocks.markSynced).toHaveBeenCalledWith(["client"]);
	});
	it("keeps filled status when a stale open caller receives an open observation", async () => {
		const writes = receiptFixture("filled", "10");
		mocks.rows.mockResolvedValue([
			{
				client_order_id: "client",
				order_id: "venue-order",
				status: "open",
				attributes: { token_id: "123" },
			},
		]);
		mocks.getOrder.mockResolvedValue({
			found: receipt({
				status: "open",
				total_shares: 0,
				filled_size_usdc: 0,
				fill_price: undefined,
			}),
		});
		await refresh();
		expect(writes[0]).toMatchObject({ status: "filled" });
		expect(writes[0]).not.toHaveProperty("shares");
	});
});
