// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/trading/order-ledger-mode-stamp.test`
 * Purpose: Prove MODE_STAMPED_FROM_ACCOUNT — the ledger stamps
 *   `poly_copy_trade_decisions.mode` from the row's OWN billing account, so two
 *   accounts writing through one ledger instance get different labels. The dep
 *   this replaces (`paperEnforceMode`) was read once at construction, which made
 *   every row on a pod carry the same mode no matter who produced it.
 * Scope: Unit. Mode stamping uses an insert capture. Cancellation executes the
 *   public writer's generated status SQL in in-memory SQLite. Receipt tests
 *   capture accounting patches; none proves PostgreSQL locking, jsonb or RLS.
 *   Account-mode SQL is covered by `tests/component/db/execution-venue.int.test.ts`.
 * Invariants:
 *   - mode comes from the account, per write
 *   - an unresolvable account fails the write rather than guessing `'live'`
 *   - cancellation reasons cannot downgrade a durable fill or touch another order
 * Side-effects: none
 * Links: src/features/trading/order-ledger.ts
 * @internal
 */

import { DatabaseSync } from "node:sqlite";
import { polyCopyTradeFills } from "@cogni/db-schema/copy-trade";
import {
	polyPositionGapActions,
	polyPositionGapCohorts,
	polyPositionGapReservations,
} from "@cogni/db-schema/position-gap";
import type { OrderReceipt } from "@cogni/poly-market-provider";
import { getTableName, type SQL, type Table } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import { runReconcileOnce } from "@/bootstrap/jobs/order-reconciler.job";
import { PositionGapRuntimeStore } from "@/features/copy-trade/position-gap-runtime-store";

// Model the collateral amount without constructing a wallet or service.
vi.mock("@/bootstrap/capabilities/poly-trade-executor", () => ({
	requiredBuyCollateralAtomic: (usdc: number) =>
		BigInt(Math.ceil(usdc * 1_000_000)),
}));

import {
	ledgerCountedIntentUsdc,
	ledgerFinalCancellationUsdc,
} from "@/features/trading/ledger-lifecycle";
import { createOrderLedger } from "@/features/trading/order-ledger";
import type {
	LedgerRow,
	RecordDecisionInput,
} from "@/features/trading/order-ledger.types";

const LIVE_ACCOUNT = "acct-live";
const PAPER_ACCOUNT = "acct-paper";

// Execute the actual writer's portable status expression and identity predicate.
// SQLite is in memory only. This proves SQL value semantics, not PG row locks,
// RLS or jsonb concatenation (those still require the component lane).
it.each([
	"pending",
	"open",
	"partial",
	"error",
	"canceled",
	"filled",
	"concurrent fill",
])(
	"cancellation attaches its reason without regressing durable %s",
	async (status) => {
		const sqlDb = new DatabaseSync(":memory:");
		try {
			sqlDb.exec(`CREATE TABLE poly_copy_trade_fills (
				client_order_id TEXT, status TEXT, order_id TEXT, shares TEXT);
				INSERT INTO poly_copy_trade_fills VALUES
				('client', '${status === "concurrent fill" ? "canceled" : status}', 'venue-order', '5'),
				('unrelated', 'open', 'other-order', '7')`);
			let attributes: Record<string, unknown> = {};
			const db = {
				update: () => ({
					set: (patch: Record<string, unknown>) => ({
						where: async (predicate: SQL) => {
							// Deterministically land the competing writer after this call
							// starts, before its UPDATE evaluates the durable row.
							if (status === "concurrent fill")
								sqlDb.exec(
									"UPDATE poly_copy_trade_fills SET status = 'filled' WHERE client_order_id = 'client'",
								);
							expect(Object.keys(patch).sort()).toEqual([
								"attributes",
								"status",
								"updatedAt",
							]);
							// Use Drizzle's actual SQL generation, including the writer's
							// predicate; do not reimplement terminal transitions in the fake.
							const query = drizzle
								.mock()
								.update(polyCopyTradeFills)
								.set({ status: patch.status as string | SQL })
								.where(predicate)
								.toSQL();
							sqlDb
								.prepare(query.sql.replace(/\$\d+/g, "?"))
								.run(...(query.params as string[]));
							attributes = savedAttributes(patch);
						},
					}),
				}),
			} as unknown as PostgresJsDatabase<Record<string, unknown>>;
			const ledger = createOrderLedger({
				db,
				logger: silentLogger(),
				resolveExecutionMode: async () => "live",
			});
			// These are the durable states immediately before the final reason write
			// in quote-session / late-settle; a competing fill may already have won.
			await ledger.markCanceled({
				client_order_id: "client",
				reason: "late_settle_ineligible",
			});
			expect(
				sqlDb
					.prepare(
						"SELECT * FROM poly_copy_trade_fills WHERE client_order_id = 'client'",
					)
					.get(),
			).toMatchObject({
				status:
					status === "filled" || status === "concurrent fill"
						? "filled"
						: "canceled",
				order_id: "venue-order",
				shares: "5",
			});
			expect(attributes).toEqual({ reason: "late_settle_ineligible" });
			expect(
				sqlDb
					.prepare(
						"SELECT * FROM poly_copy_trade_fills WHERE client_order_id = 'unrelated'",
					)
					.get(),
			).toMatchObject({ status: "open", order_id: "other-order", shares: "7" });
		} finally {
			sqlDb.close();
		}
	},
);

function silentLogger(): Logger {
	const logger = {
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => logger,
	};
	return logger as unknown as Logger;
}

/**
 * Captures what the ledger hands the writer. Not a database.
 *
 * `@tests/_fakes/drizzle-query-chain` covers the read side; this is the insert
 * side, where the VALUES object is the thing under test.
 */
function captureDb() {
	const rows: Array<Record<string, unknown>> = [];
	const db = {
		insert: () => ({
			values: async (value: Record<string, unknown>) => {
				rows.push(value);
			},
		}),
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
	return { db, rows };
}

function decision(billingAccountId: string): RecordDecisionInput {
	return {
		billing_account_id: billingAccountId,
		created_by_user_id: "user-1",
		target_id: "11111111-1111-4111-8111-111111111111",
		fill_id: "data-api:abc",
		outcome: "skipped",
		reason: "already_placed",
		intent: {},
		receipt: null,
		decided_at: new Date("2026-10-07T00:00:00.000Z"),
	};
}

describe("order ledger mode stamping (MODE_STAMPED_FROM_ACCOUNT)", () => {
	it("stamps each row from its own account, in one ledger instance", async () => {
		const { db, rows } = captureDb();
		const ledger = createOrderLedger({
			db,
			logger: silentLogger(),
			resolveExecutionMode: async (billingAccountId) =>
				billingAccountId === PAPER_ACCOUNT ? "paper" : "live",
		});

		await ledger.recordDecision(decision(LIVE_ACCOUNT));
		await ledger.recordDecision(decision(PAPER_ACCOUNT));

		expect(rows.map((row) => row.mode)).toEqual(["live", "paper"]);
		expect(rows.map((row) => row.billingAccountId)).toEqual([
			LIVE_ACCOUNT,
			PAPER_ACCOUNT,
		]);
	});

	it("fails the write when the account's mode cannot be resolved", async () => {
		const { db, rows } = captureDb();
		const ledger = createOrderLedger({
			db,
			logger: silentLogger(),
			resolveExecutionMode: async () => {
				throw new Error("no_connection");
			},
		});

		await expect(ledger.recordDecision(decision(LIVE_ACCOUNT))).rejects.toThrow(
			"no_connection",
		);
		// NO_FABRICATED_VALUES: nothing was written with a guessed label.
		expect(rows).toEqual([]);
	});
});

// Exercise the real public receipt writer, including its transaction and saved
// accounting patch. This capture deliberately makes no claim about SQL/RLS.
function receiptWriter(mode: "paper" | "live", status = "canceled") {
	const row = {
		orderId: "venue-order",
		mode,
		status,
		price: "0.45",
		shares: "5",
		feesUsdc: null,
		attributes: {
			filled_size_usdc: 2.25,
			realized_fill_source:
				mode === "paper" ? "paper_order_receipt" : "clob_associated_trades",
		} as Record<string, unknown>,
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
					Object.assign(row, patch, {
						attributes: { ...row.attributes, ...savedAttributes(patch) },
					});
				},
			}),
		}),
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
	const ledger = createOrderLedger({
		db,
		logger: silentLogger(),
		resolveExecutionMode: async () => mode,
	});
	return { ledger, writes, row };
}
function correctedReceipt(mode: "paper" | "live", cost: number): OrderReceipt {
	return {
		order_id: "venue-order",
		client_order_id: "venue-order",
		status: "canceled",
		total_shares: 5,
		filled_size_usdc: cost,
		fill_price: cost / 5,
		submitted_at: "2026-12-11T00:00:00.000Z",
		attributes: {
			realizedFillSource:
				mode === "paper" ? "paper_order_receipt" : "clob_associated_trades",
		},
	};
}
function savedAttributes(patch: Record<string, unknown>) {
	const query = new PgDialect().sqlToQuery(patch.attributes as SQL);
	return JSON.parse(
		query.params.find(
			(value) => typeof value === "string" && value.startsWith("{"),
		) as string,
	);
}
// Fixed persisted values model the scale-8 DB read; native receipts stay unrounded.
for (const status of ["canceled", "filled"] as const) {
	it.each([
		[4.000000004, "4.00000000"],
		[4.000000006, "4.00000001"],
		[4.000000005, "4.00000001"],
		[0.1 + 0.2, "0.30000000"],
		[5e-9, "0.00000001"],
	] as const)(
		`scale-8 ${status} replays and corrects native %s shares`,
		async (shares, persisted) => {
			for (const seam of ["receipt", "reconciler"] as const) {
				const { ledger, row, writes } = receiptWriter("live", status);
				row.shares = persisted;
				for (const cost of [2.25, 2, 2.5, 2.5]) {
					// Simulate the read after each numeric persistence round-trip.
					row.shares = persisted;
					if (seam === "receipt") {
						await ledger.markOrderId({
							client_order_id: "client",
							observation: "venue_get_order",
							receipt: {
								...correctedReceipt("live", cost),
								status,
								total_shares: shares,
								fill_price: cost / shares,
							},
						});
					} else {
						await runReconcileOnce({
							ledger: {
								listOpenOrPending: async () => [
									{
										client_order_id: "client",
										order_id: "venue-order",
										mode: "live",
										billing_account_id: LIVE_ACCOUNT,
										status,
										executed_shares: Number(persisted),
										attributes: row.attributes,
									},
								],
								updateStatus: ledger.updateStatus,
								markSynced: async () => {},
								markReconcileAttempted: async () => {},
							} as never,
							getOrderForTenant: async () => ({
								found: {
									...correctedReceipt("live", cost),
									status,
									total_shares: shares,
									fill_price: cost / shares,
								},
							}),
							logger: silentLogger(),
							metrics: { incr() {} } as never,
							notFoundGraceMs: 0,
						});
					}
					expect(row.attributes.filled_size_usdc).toBe(cost);
				}
				expect(writes).toHaveLength(4);
			}
		},
	);
	it.each([false, true])(
		"native reconcile checks the current locked row (stale regression=%s)",
		async (regression) => {
			const { ledger, row, writes } = receiptWriter("live", status);
			row.shares = regression ? "5.00000000" : "4.00000000";
			await runReconcileOnce({
				ledger: {
					listOpenOrPending: async () => [
						{
							client_order_id: "client",
							order_id: "venue-order",
							mode: "live",
							billing_account_id: LIVE_ACCOUNT,
							status,
							executed_shares: regression ? 4 : 3,
							attributes: { ...row.attributes },
						},
					],
					updateStatus: ledger.updateStatus,
					markSynced: async () => {},
					markReconcileAttempted: async () => {},
				} as never,
				getOrderForTenant: async () => ({
					found: {
						...correctedReceipt("live", 1.7),
						status,
						total_shares: 4.000000004,
						fill_price: 1.7 / 4.000000004,
					},
				}),
				logger: silentLogger(),
				metrics: { incr() {} } as never,
				notFoundGraceMs: 0,
			});
			expect(writes).toHaveLength(regression ? 0 : 1);
			expect(row.attributes.filled_size_usdc).toBe(regression ? 2.25 : 1.7);
		},
	);
	it("accepts unchanged native accounting without replacing accepted fill", async () => {
		const { ledger, row } = receiptWriter("live", status);
		row.shares = "4.00000000";
		await ledger.markOrderId({
			client_order_id: "client",
			receipt: {
				...correctedReceipt("live", 2.25),
				status,
				total_shares: 4.000000004,
				fill_price: 2.25 / 4.000000004,
			},
		});
		expect(row.shares).toBe("4.00000000");
	});
	it.each([
		[4, 2.5],
		[4.00000002, 2],
	] as const)(
		"refuses distinct persisted quantity %s at cost %s",
		async (shares, cost) => {
			const { ledger, row, writes } = receiptWriter("live", status);
			row.shares = "4.00000001";
			await expect(
				ledger.markOrderId({
					client_order_id: "client",
					observation: "venue_get_order",
					receipt: {
						...correctedReceipt("live", cost),
						status,
						total_shares: shares,
						fill_price: cost / shares,
					},
				}),
			).rejects.toThrow("ledger_final_accounting_unconfirmed");
			await runReconcileOnce({
				ledger: {
					listOpenOrPending: async () => [
						{
							client_order_id: "client",
							order_id: "venue-order",
							mode: "live",
							billing_account_id: LIVE_ACCOUNT,
							status,
							executed_shares: 4.000000004,
							attributes: row.attributes,
						},
					],
					updateStatus: ledger.updateStatus,
					markSynced: async () => {},
					markReconcileAttempted: async () => {},
				} as never,
				getOrderForTenant: async () => ({
					found: {
						...correctedReceipt("live", cost),
						status,
						total_shares: shares,
						fill_price: cost / shares,
					},
				}),
				logger: silentLogger(),
				metrics: { incr() {} } as never,
				notFoundGraceMs: 0,
			});
			expect(writes).toEqual([]);
		},
	);
}

describe("authenticated cumulative accounting through markOrderId", () => {
	for (const mode of ["paper", "live"] as const) {
		for (const status of ["canceled", "filled"] as const) {
			it.each([2.5, 2])(
				`${mode} ${status}: corrects unchanged shares to %s USDC`,
				async (cost) => {
					const { ledger, writes } = receiptWriter(mode, status);
					await ledger.markOrderId({
						client_order_id: "client",
						receipt: { ...correctedReceipt(mode, cost), status },
						observation: "venue_get_order",
					});
					expect(writes).toHaveLength(1);
					expect(writes[0]).toMatchObject({
						status,
						shares: "5",
						price: String(cost / 5),
					});
					expect(savedAttributes(writes[0] ?? {})).toMatchObject({
						filled_size_usdc: cost,
						realized_fill_source:
							mode === "paper"
								? "paper_order_receipt"
								: "clob_associated_trades",
					});
				},
			);
		}
	}
	it.each([
		["wrong order", { order_id: "other" }],
		[
			"share regression",
			{ total_shares: 4, filled_size_usdc: 2, fill_price: 0.5 },
		],
		[
			"lower cost with more shares",
			{ total_shares: 6, filled_size_usdc: 2.1, fill_price: 0.35 },
		],
		["incoherent cost", { filled_size_usdc: 2.5, fill_price: 0.45 }],
		["missing quantity", { total_shares: undefined }],
		["unknown source", { attributes: { realizedFillSource: "unknown" } }],
		[
			"zero cannot erase shares",
			{ total_shares: 0, filled_size_usdc: 0, attributes: { sizeMatched: 0 } },
		],
	] as const)("refuses %s without a write", async (_name, patch) => {
		const { ledger, writes } = receiptWriter("live");
		await expect(
			ledger.markOrderId({
				client_order_id: "client",
				receipt: { ...correctedReceipt("live", 2.5), ...patch },
				observation: "venue_get_order",
			}),
		).rejects.toThrow();
		expect(writes).toEqual([]);
	});
	it("ordinary acknowledgement cannot lower verified cost", async () => {
		const { ledger, writes } = receiptWriter("live");
		await expect(
			ledger.markOrderId({
				client_order_id: "client",
				receipt: correctedReceipt("live", 2),
			}),
		).rejects.toThrow("ledger_final_accounting_unconfirmed");
		expect(writes).toEqual([]);
	});
});

// Small stateful write capture: executes the public runtime and shared writer,
// but deliberately does not emulate SQL expressions, locking or tenant RLS.
it("recovers canceled -> filled, then releases redeemed exposure exactly once", async () => {
	const scope = {
		billingAccountId: "account",
		createdByUserId: "owner",
		targetId: "target",
	};
	const action: Record<string, unknown> = {
		id: "buy",
		...scope,
		clientOrderId: "client",
		orderId: "venue-order",
		cohortId: "cohort",
		status: "canceled",
		desiredShares: "10",
		notionalUsdc: "5",
		limitPrice: "0.5",
		filledShares: "4",
		filledUsdc: "2",
		plannerAction: { realized_fill_source: "clob_associated_trades" },
	};
	const ledger: Record<string, unknown> = {
		...scope,
		clientOrderId: "client",
		orderId: "venue-order",
		mode: "live",
		status: "canceled",
		price: "0.5",
		shares: "4",
		feesUsdc: null,
		positionLifecycle: "open",
		updatedAt: new Date("2026-12-11T00:00:00Z"),
		attributes: {
			filled_size_usdc: 2,
			realized_fill_source: "clob_associated_trades",
		},
	};
	const reservation: Record<string, unknown> = {
		id: "reservation",
		state: "active",
		budgetNotionalUsdc: "5",
		executorCashGuardAtomic: "5000000",
		releasedCashGuardAtomic: "5000000",
		releasedBudgetUsdc: "3",
		filledCostUsdc: "2",
	};
	const rows = new Map<string, Record<string, unknown>>([
		[getTableName(polyPositionGapActions), action],
		[getTableName(polyCopyTradeFills), ledger],
		[getTableName(polyPositionGapReservations), reservation],
		[getTableName(polyPositionGapCohorts), {}],
	]);
	const db = {
		transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
		execute: async () => [],
		select: () => ({
			from: (table: unknown) => {
				const query = {
					where: () => query,
					innerJoin: () => query,
					orderBy: () => query,
					limit: async () => [rows.get(getTableName(table as Table))],
					// The test supplies the lifecycle selection; release eligibility is the
					// real method's identity/accounting/status checks below that SQL boundary.
					for: async () =>
						reservation.state === "active" &&
						ledger.positionLifecycle === "redeemed"
							? [
									{
										ledger,
										action,
										reservationId: reservation.id,
										cohortId: "cohort",
										budget: "5",
										lifecycle: "redeemed",
									},
								]
							: [],
				};
				return query;
			},
		}),
		update: (table: unknown) => ({
			set: (patch: Record<string, unknown>) => ({
				where: async () => {
					const row = rows.get(getTableName(table as Table));
					if (!row) throw Error("unexpected update");
					const attributes = patch.attributes
						? { ...(row.attributes as object), ...savedAttributes(patch) }
						: undefined;
					Object.assign(
						row,
						patch,
						attributes ? { attributes } : {},
						typeof patch.releasedCashGuardAtomic === "object"
							? { releasedCashGuardAtomic: row.executorCashGuardAtomic }
							: {},
					);
				},
			}),
		}),
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
	const store = new PositionGapRuntimeStore(
		db as unknown as ConstructorParameters<typeof PositionGapRuntimeStore>[0],
	);
	const receipt = {
		...correctedReceipt("live", 5),
		status: "filled" as const,
		total_shares: 10,
		fill_price: 0.5,
	};
	const cancelReceipt = {
		...receipt,
		status: "canceled" as const,
		total_shares: 4,
		filled_size_usdc: 2,
	};
	await store.markPlacementReceipt("buy", cancelReceipt, "venue_get_order");
	await store.markPlacementReceipt(
		"buy",
		{ ...cancelReceipt, status: "partial" },
		"venue_get_order",
	);
	expect(ledger.status).toBe("canceled");
	expect(action.status).toBe("canceled");
	expect(reservation).toMatchObject({
		filledCostUsdc: "2",
		releasedBudgetUsdc: "3",
		releasedCashGuardAtomic: "5000000",
	});
	// Contradiction commits accounting and conservative headroom before refusing.
	await expect(
		store.markPlacementReceipt(
			"buy",
			{ ...cancelReceipt, status: "open" },
			"venue_get_order",
		),
	).rejects.toThrow("position_gap_order_state_recovery_pending");
	expect(ledger.status).toBe("error");
	expect(action.status).toBe("canceled");
	expect(action.plannerAction).toMatchObject({
		order_state_recovery_pending: true,
	});
	expect(reservation).toMatchObject({
		filledCostUsdc: "2",
		releasedBudgetUsdc: "0",
		releasedCashGuardAtomic: "2000000",
	});
	await store.markPlacementReceipt("buy", cancelReceipt, "venue_get_order");
	await expect(
		store.markPlacementReceipt(
			"buy",
			{ ...receipt, status: "partial", total_shares: 6, filled_size_usdc: 3 },
			"venue_get_order",
		),
	).rejects.toThrow("position_gap_order_state_recovery_pending");
	expect(ledger.status).toBe("error");
	expect(action).toMatchObject({
		status: "canceled",
		filledShares: "6",
		filledUsdc: "3",
	});
	expect(reservation).toMatchObject({
		filledCostUsdc: "3",
		releasedBudgetUsdc: "0",
		releasedCashGuardAtomic: "3000000",
	});
	// True late fills on an order still reported canceled change acquired
	// exposure only. Replaying them must not reserve its unfilled shares.
	await store.markPlacementReceipt(
		"buy",
		{ ...cancelReceipt, total_shares: 6, filled_size_usdc: 3 },
		"venue_get_order",
	);
	const lateCanceled = {
		...cancelReceipt,
		total_shares: 7,
		filled_size_usdc: 3.5,
	};
	await store.markPlacementReceipt("buy", lateCanceled, "venue_get_order");
	await store.markPlacementReceipt("buy", lateCanceled, "venue_get_order");
	expect(ledger.status).toBe("canceled");
	expect(action).toMatchObject({
		status: "canceled",
		filledShares: "7",
		filledUsdc: "3.5",
	});
	expect(reservation).toMatchObject({
		filledCostUsdc: "3.5",
		releasedBudgetUsdc: "1.5",
		releasedCashGuardAtomic: "5000000",
	});
	await store.markPlacementReceipt("buy", receipt, "venue_get_order");
	expect(ledger.status).toBe("filled");
	expect(action).toMatchObject({
		status: "filled",
		filledShares: "10",
		filledUsdc: "5",
	});
	expect(reservation).toMatchObject({
		state: "active",
		filledCostUsdc: "5",
		releasedBudgetUsdc: "0",
	});
	expect(await store.releaseTerminalExposure(scope)).toBe(0);
	ledger.positionLifecycle = "redeemed";
	expect(await store.releaseTerminalExposure(scope)).toBe(1);
	expect(reservation).toMatchObject({
		state: "released",
		releaseReason: "winner_redeemed",
		releasedBudgetUsdc: "5",
	});
	await store.markPlacementReceipt("buy", receipt, "venue_get_order");
	expect(await store.releaseTerminalExposure(scope)).toBe(0);
	expect(reservation.state).toBe("released");
	// Settlement of the holding cannot erase uncertainty about its order.
	action.status = "canceled";
	ledger.status = "canceled";
	await store.markPlacementReceipt(
		"buy",
		{ ...receipt, status: "canceled" },
		"venue_get_order",
	);
	await expect(
		store.markPlacementReceipt(
			"buy",
			{ ...receipt, status: "open" },
			"venue_get_order",
		),
	).rejects.toThrow("position_gap_order_state_recovery_pending");
	expect(reservation).toMatchObject({
		state: "active",
		releasedBudgetUsdc: "0",
	});
	// This capture does not evaluate preserveTerminalLifecycle SQL; CI checks it.
	ledger.positionLifecycle = "redeemed";
	expect(await store.releaseTerminalExposure(scope)).toBe(0);
	await store.markPlacementReceipt(
		"buy",
		{ ...receipt, status: "canceled" },
		"venue_get_order",
	);
	expect(reservation).toMatchObject({
		state: "released",
		releaseReason: "winner_redeemed",
		releasedBudgetUsdc: "5",
	});
	expect(await store.releaseTerminalExposure(scope)).toBe(0);
});

for (const mode of ["live", "paper"] as const) {
	for (const status of ["filled", "canceled"] as const) {
		it.each([2.5, 2])(
			`reconciler ${mode} ${status} accepts the same exact-order correction to %s USDC`,
			async (cost) => {
				const { ledger, writes } = receiptWriter(mode, "partial");
				const source =
					mode === "live" ? "clob_associated_trades" : "paper_order_receipt";
				await ledger.updateStatus({
					client_order_id: "client",
					order_id: "venue-order",
					status,
					total_shares: 5,
					filled_size_usdc: cost,
					fill_price: cost / 5,
					realized_fill_source: source,
					final_order_observation: {
						source: "venue_get_order",
						order_id: "venue-order",
						status,
						filled_size_usdc: cost,
						observed_at: "2026-12-11T00:00:00Z",
						fill_evidence: source,
					},
				});
				expect(writes).toHaveLength(1);
				expect(writes[0]).toMatchObject({
					status,
					shares: "5",
					price: String(cost / 5),
				});
				expect(savedAttributes(writes[0] ?? {})).toMatchObject({
					filled_size_usdc: cost,
					final_order_observation: { status },
				});
			},
		);
	}
}

it.each([
	[
		"wrong final identity",
		{
			final_order_observation: {
				source: "venue_get_order",
				order_id: "other",
				status: "canceled",
				filled_size_usdc: 2.5,
				observed_at: "2026-12-11T00:00:00Z",
				fill_evidence: "clob_associated_trades",
			},
		},
	],
	[
		"regressive shares",
		{ total_shares: 4, filled_size_usdc: 2, fill_price: 0.5 },
	],
	["incoherent fill", { fill_price: 0.45 }],
	["wrong venue source", { realized_fill_source: "paper_order_receipt" }],
] as const)("reconciler refuses %s", async (_name, patch) => {
	const { ledger, writes } = receiptWriter("live");
	await expect(
		ledger.updateStatus({
			client_order_id: "client",
			order_id: "venue-order",
			status: "canceled",
			total_shares: 5,
			filled_size_usdc: 2.5,
			fill_price: 0.5,
			realized_fill_source: "clob_associated_trades",
			final_order_observation: {
				source: "venue_get_order",
				order_id: "venue-order",
				status: "canceled",
				filled_size_usdc: 2.5,
				observed_at: "2026-12-11T00:00:00Z",
				fill_evidence: "clob_associated_trades",
			},
			...patch,
		}),
	).rejects.toThrow("ledger_final_accounting_unconfirmed");
	expect(writes).toEqual([]);
});

for (const status of ["filled", "canceled"] as const) {
	it.each([
		"absent",
		"wrong_status",
		"wrong_source",
		"wrong_evidence",
		"empty_time",
	] as const)(
		`reconciler ${status} refuses correction with %s final evidence`,
		async (kind) => {
			const { ledger, writes } = receiptWriter("live", "partial");
			const final = {
				source: "venue_get_order" as const,
				order_id: "venue-order",
				status,
				filled_size_usdc: 2,
				observed_at: "2026-12-11T00:00:00Z",
				fill_evidence: "clob_associated_trades" as const,
			};
			await expect(
				ledger.updateStatus({
					client_order_id: "client",
					order_id: "venue-order",
					status,
					total_shares: 5,
					filled_size_usdc: 2,
					fill_price: 0.4,
					realized_fill_source: "clob_associated_trades",
					...(kind === "absent"
						? {}
						: {
								final_order_observation: {
									...final,
									...(kind === "wrong_status"
										? {
												status:
													status === "filled"
														? ("canceled" as const)
														: ("filled" as const),
											}
										: {}),
									...(kind === "wrong_source"
										? { source: "cancel_ack" as never }
										: {}),
									...(kind === "wrong_evidence"
										? { fill_evidence: "paper_order_receipt" as const }
										: {}),
									...(kind === "empty_time" ? { observed_at: "" } : {}),
								},
							}),
				}),
			).rejects.toThrow("ledger_final_accounting_unconfirmed");
			expect(writes).toEqual([]);
		},
	);
}

// Ordered observations at the real shared writer seam. Captures JS accounting,
// not PostgreSQL locks, jsonb or RLS (covered in the component suite).
it.each(["live", "paper"] as const)(
	"%s preserves final cancellation on a delayed partial, but recovers local acknowledgements and added fills",
	async (mode) => {
		const { ledger, row } = receiptWriter(mode, "partial");
		row.shares = "2";
		row.price = "0.99";
		row.attributes.filled_size_usdc = 1.98;
		const cancel = {
			...correctedReceipt(mode, 1.98),
			total_shares: 2,
			fill_price: 0.99,
		};
		await ledger.markOrderId({
			client_order_id: "client",
			receipt: cancel,
			observation: "venue_get_order",
		});
		const final = row.attributes;
		await ledger.markOrderId({
			client_order_id: "client",
			receipt: { ...cancel, status: "partial" },
			observation: "venue_get_order",
		});
		expect(row.status).toBe("canceled");
		expect(row.shares).toBe("2");
		expect(row.attributes).toEqual(final);
		await ledger.updateStatus({
			client_order_id: "client",
			order_id: "venue-order",
			status: "partial",
			total_shares: 2,
			filled_size_usdc: 1.98,
			fill_price: 0.99,
			realized_fill_source:
				mode === "live" ? "clob_associated_trades" : "paper_order_receipt",
		});
		expect(row.status).toBe("canceled");
		expect(row.attributes).toEqual(final);
		// New execution may contradict the prior cancellation accounting.
		await ledger.markOrderId({
			client_order_id: "client",
			receipt: {
				...cancel,
				status: "partial",
				total_shares: 3,
				filled_size_usdc: 2.97,
			},
			observation: "venue_get_order",
		});
		expect(row.status).toBe("error");
		expect(row.attributes.order_state_recovery_pending).toBe(true);
		expect(row.shares).toBe("3");
		const local = receiptWriter(mode);
		await local.ledger.markOrderId({
			client_order_id: "client",
			receipt: { ...correctedReceipt(mode, 2.25), status: "partial" },
			observation: "venue_get_order",
		});
		expect(local.row.status).toBe("partial");
	},
);

// A delayed placement acknowledgement is not an authenticated order-state read.
it.each(["live", "paper"] as const)(
	"%s distinguishes a delayed open acknowledgement from authenticated open truth",
	async (mode) => {
		const { ledger, row } = receiptWriter(mode);
		const receipt = correctedReceipt(mode, 2.25);
		await ledger.markOrderId({
			client_order_id: "client",
			receipt,
			observation: "venue_get_order",
		});
		await ledger.markOrderId({
			client_order_id: "client",
			receipt: { ...receipt, status: "open" },
		});
		expect(row.status).toBe("canceled");
		await ledger.markOrderId({
			client_order_id: "client",
			receipt: { ...receipt, status: "open" },
			observation: "venue_get_order",
		});
		expect(row.status).toBe("error");
		expect(row.attributes.order_state_recovery_pending).toBe(true);
		expect(row.shares).toBe("5");
		expect(row.attributes.filled_size_usdc).toBe(2.25);
	},
);

// Same shared accounting contract when an external reconciler reaches the root
// writer before Position-gap's own next native read. PostgreSQL coverage below
// the store remains in position-gap-runtime.int.test.ts.
for (const mode of ["live", "paper"] as const) {
	it.each(["canceled", "filled"] as const)(
		`${mode} root recovery retains 6/2.70 and resolves %s without releasing intent early`,
		async (terminal) => {
			const { ledger, row } = receiptWriter(mode);
			row.attributes.size_usdc = 5;
			const canceled = correctedReceipt(mode, 2.25);
			await ledger.markOrderId({
				client_order_id: "client",
				receipt: canceled,
				observation: "venue_get_order",
			});
			const growing = {
				...canceled,
				status: "partial" as const,
				total_shares: 6,
				filled_size_usdc: 2.7,
				fill_price: 0.45,
			};
			await ledger.markOrderId({
				client_order_id: "client",
				receipt: growing,
				observation: "venue_get_order",
			});
			const saved = () =>
				({
					status: row.status,
					mode,
					order_id: row.orderId,
					executed_shares: Number(row.shares),
					attributes: row.attributes,
					position_lifecycle: "redeemed",
				}) as LedgerRow;
			expect(row.status).toBe("error");
			expect(row.shares).toBe("6");
			expect(row.attributes.filled_size_usdc).toBe(2.7);
			expect(ledgerCountedIntentUsdc(saved())).toBe(5);
			expect(ledgerFinalCancellationUsdc(saved())).toBeNull();
			// Simulate a later local cancel status write. Saved uncertainty wins even
			// though cumulative cost or the holding's lifecycle looks final.
			row.status = "canceled";
			expect(ledgerCountedIntentUsdc(saved())).toBe(5);
			await ledger.markOrderId({ client_order_id: "client", receipt: growing });
			expect(row.status).toBe("error");
			expect(row.attributes.order_state_recovery_pending).toBe(true);
			await ledger.updateStatus({
				client_order_id: "client",
				order_id: "venue-order",
				status: terminal,
				total_shares: 6,
				filled_size_usdc: 2.7,
				fill_price: 0.45,
				realized_fill_source:
					mode === "live" ? "clob_associated_trades" : "paper_order_receipt",
				final_order_observation: {
					source: "venue_get_order",
					order_id: "venue-order",
					status: terminal,
					filled_size_usdc: 2.7,
					observed_at: "2026-12-11T00:01:00Z",
					fill_evidence:
						mode === "live" ? "clob_associated_trades" : "paper_order_receipt",
				},
			});
			expect(row.status).toBe(terminal);
			expect(row.attributes.order_state_recovery_pending).toBe(false);
			// The holding is still settled; only the order reservation was uncertain.
			expect(ledgerCountedIntentUsdc(saved())).toBe(0);
		},
	);
}
