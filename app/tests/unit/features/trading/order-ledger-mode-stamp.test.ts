// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@tests/unit/features/trading/order-ledger-mode-stamp.test`
 * Purpose: Prove MODE_STAMPED_FROM_ACCOUNT — the ledger stamps
 *   `poly_copy_trade_decisions.mode` from the row's OWN billing account, so two
 *   accounts writing through one ledger instance get different labels. The dep
 *   this replaces (`paperEnforceMode`) was read once at construction, which made
 *   every row on a pod carry the same mode no matter who produced it.
 * Scope: Unit. The injected `db` is an insert-capture, not a database: the
 *   assertion is about WHICH value the writer is handed, not about SQL. The SQL
 *   side of this change (the venue predicate itself) is proven in
 *   `tests/component/db/execution-venue.int.test.ts` against real Postgres.
 * Invariants:
 *   - mode comes from the account, per write
 *   - an unresolvable account fails the write rather than guessing `'live'`
 * Side-effects: none
 * Links: src/features/trading/order-ledger.ts
 * @internal
 */

import type { OwnOrderTrade } from "@cogni/poly-market-provider";
import { fakeSelectDb } from "@tests/_fakes/drizzle-query-chain";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { describe, expect, it } from "vitest";

import { timedLedgerOp } from "@/features/trading/ledger-timing";
import { createOrderLedger } from "@/features/trading/order-ledger";
import type { RecordDecisionInput } from "@/features/trading/order-ledger.types";

const LIVE_ACCOUNT = "acct-live";
const PAPER_ACCOUNT = "acct-paper";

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
			makerReadConcurrency: 1,
			readDb: db,
			hotDb: db,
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
			makerReadConcurrency: 1,
			readDb: db,
			hotDb: db,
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

/** A drizzle-like select chain: every call returns the chain; awaiting it settles with `result`. */
function pendingChain(result: () => Promise<unknown>): unknown {
	const chain: unknown = new Proxy(() => {}, {
		get: (_target, key) =>
			key === "then"
				? (ok: (value: unknown) => unknown, bad: (error: unknown) => unknown) =>
						result().then(ok, bad)
				: () => chain,
		apply: () => chain,
	});
	return chain;
}

function recordingPool(label: string, hits: string[]) {
	const selectFake = fakeSelectDb([]) as unknown as {
		select: (...args: unknown[]) => unknown;
		selectDistinct: (...args: unknown[]) => unknown;
	};
	const tx = {
		execute: async () => [],
		select: (...args: unknown[]) => {
			if (label === "service_read") return selectFake.select(...args);
			return {
				from: () => ({
					where: () => ({
						limit: () => {
							const rows = [
								{
									orderId: "ord-1",
									mode: "live",
									price: "0.47",
									shares: "0",
									feesUsdc: "0",
									attributes: {},
									status: "open",
								},
							];
							return Object.assign(Promise.resolve(rows), {
								for: async () => rows,
							});
						},
					}),
				}),
			};
		},
		selectDistinct: (...args: unknown[]) => selectFake.selectDistinct(...args),
		update: () => ({
			set: () => ({
				where: async () => [],
			}),
		}),
	};
	return {
		select: (...args: unknown[]) => {
			hits.push(`${label}:select`);
			return selectFake.select(...args);
		},
		selectDistinct: (...args: unknown[]) => {
			hits.push(`${label}:selectDistinct`);
			return selectFake.selectDistinct(...args);
		},
		execute: async () => {
			hits.push(`${label}:execute`);
			return [];
		},
		update: () => ({
			set: () => ({
				where: () => ({
					returning: async () => {
						hits.push(`${label}:update_returning`);
						return [
							{
								mode: "live",
								status: "canceled",
								shares: "0",
								rawFilled: 0,
								finalSet: false,
								execMs: "0.4",
							},
						];
					},
				}),
			}),
		}),
		transaction: async (fn: (txArg: typeof tx) => Promise<unknown>) => {
			hits.push(`${label}:transaction`);
			return fn(tx);
		},
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
}

describe("order ledger pool isolation (story.5041)", () => {
	it("admits only one maker read across owners and releases the slot on failure", async () => {
		const hits: string[] = [];
		const db = recordingPool("service_read", hits);
		let entered = () => {};
		const first = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// bug.5224 / bug.5263: a maker read is one statement on every environment.
		const select = db.select.bind(db);
		let submitted = 0;
		db.select = (...args: unknown[]) => {
			if (++submitted === 1) {
				entered();
				return pendingChain(async () => {
					await gate;
					throw new Error("rollback");
				});
			}
			return select(...args);
		};
		const ledger = createOrderLedger({
			db,
			hotDb: db,
			makerReadConcurrency: 1,
			readDb: db,
			logger: silentLogger(),
			resolveExecutionMode: async () => "paper",
		});
		const requests = Array.from({ length: 10 }, (_, index) =>
			ledger.readMakerMarketExposure?.({
				billing_account_id: `acct-${index}`,
				created_by_user_id: `user-${index}`,
				market_id: "prediction-market:polymarket:0xc0ffee",
			}),
		);
		await first;
		await db.execute("select 1");
		expect(submitted).toBe(1);
		expect(hits).toEqual(["service_read:execute"]);
		release();
		await expect(requests[0]).rejects.toThrow("rollback");
		await Promise.all(requests.slice(1));
		expect(submitted).toBe(10);
	});

	it("routes maker reads to readDb and hot cancel/status writes to hotDb without touching db", async () => {
		const hits: string[] = [];
		const ledger = createOrderLedger({
			db: recordingPool("service", hits),
			hotDb: recordingPool("trading", hits),
			makerReadConcurrency: 1,
			readDb: recordingPool("service_read", hits),
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		});

		const timingLines: Record<string, unknown>[] = [];
		await timedLedgerOp(
			"find_open_rows",
			() =>
				ledger.findOpenForMakerMarket?.({
					billing_account_id: "acct-1",
					created_by_user_id: "user-1",
					target_id: "11111111-1111-4111-8111-111111111111",
					market_id: "prediction-market:polymarket:0xc0ffee",
					token_ids: ["1001"],
				}) ?? Promise.resolve([]),
			(fields) => timingLines.push(fields),
		);
		expect(timingLines[0]).toMatchObject({
			op: "find_open_rows",
			outcome: "ok",
			pools: ["service_read"],
			service_read_db_wait_ms: expect.any(Number),
			service_read_db_exec_ms: expect.any(Number),
		});
		await ledger.readMakerMarketExposure?.({
			billing_account_id: "acct-1",
			created_by_user_id: "user-1",
			market_id: "prediction-market:polymarket:0xc0ffee",
		});
		await ledger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: "acct-1",
			created_by_user_id: "user-1",
			algorithm_id: "poly.market-maker.two-sided",
			since: new Date(0),
			night_since: new Date(0),
		});
		await ledger.listMakerRecoveryPage?.({
			billingAccountId: "acct-1",
			mode: "live",
		});
		await ledger.markCanceled({
			client_order_id: "coid-1",
			reason: "quote_replaced",
			confirmed_cancel: {
				order_id: "ord-1",
				observed_at: new Date(0).toISOString(),
			},
			maker_cancel_ack: {
				billingAccountId: "acct-1",
				mode: "live",
				orderId: "ord-1",
				observedAt: new Date(0).toISOString(),
			},
		});
		await ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "ord-1",
			status: "filled",
			filled_size_usdc: 2.35,
			fill_price: 0.47,
			total_shares: 5,
			reason: "quote_replaced",
			realized_fill_source: "clob_associated_trades",
			hot: true,
		});

		// bug.5263: one-statement maker reads on every environment.
		// bug.5281: the first guard read arms the one plan probe, an EXPLAIN on readDb.
		expect(hits).toEqual([
			"service_read:select",
			"service_read:select",
			"service_read:select",
			"service_read:execute",
			"service_read:select",
			"trading:update_returning",
			"trading:transaction",
		]);
		expect(hits.some((hit) => hit.startsWith("service:"))).toBe(false);
	});

	it("fails closed when hotDb fails without falling back to db", async () => {
		const hits: string[] = [];
		const failingHot = {
			update: () => ({
				set: () => ({
					where: () => ({
						returning: async () => {
							hits.push("trading:update_fail");
							throw new Error("trading_pool_unavailable");
						},
					}),
				}),
			}),
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const ledger = createOrderLedger({
			db: recordingPool("service", hits),
			hotDb: failingHot,
			makerReadConcurrency: 1,
			readDb: recordingPool("service_read", hits),
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		});

		await expect(
			ledger.markCanceled({
				client_order_id: "coid-1",
				reason: "quote_replaced",
			}),
		).rejects.toThrow("trading_pool_unavailable");
		expect(hits).toEqual(["trading:update_fail"]);
		expect(hits.some((hit) => hit.startsWith("service:"))).toBe(false);
	});
});

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function lazyThenable(run: () => Promise<void>) {
	return {
		// biome-ignore lint/suspicious/noThenProperty: mimics Drizzle QueryPromise (SQL starts only on await/then).
		then: <T1, T2>(
			onFulfilled?: ((v: undefined) => T1 | PromiseLike<T1>) | null,
			onRejected?: ((r: unknown) => T2 | PromiseLike<T2>) | null,
		) =>
			run()
				.then(() => undefined)
				.then(onFulfilled, onRejected),
	};
}

function makeRttTestDb(opts: {
	current: Record<string, unknown>;
	insertDeferred?: ReturnType<typeof deferred>;
	updateDeferred?: ReturnType<typeof deferred>;
}) {
	const events: string[] = [];
	const forModes: string[] = [];
	let txExecuteCount = 0;
	let settledInsert = false;
	let settledUpdate = false;
	let txExited = false;
	const tx = {
		execute: async () => {
			txExecuteCount += 1;
			events.push("execute");
			return [];
		},
		select: () => ({
			from: () => ({
				where: () => ({
					limit: () => {
						const rows = [opts.current];
						return Object.assign(Promise.resolve(rows), {
							for: async (mode: string) => {
								forModes.push(mode);
								events.push(`select_for_${mode}`);
								return rows;
							},
						});
					},
				}),
			}),
		}),
		insert: () => ({
			values: () => ({
				onConflictDoNothing: () => {
					const d = opts.insertDeferred;
					return lazyThenable(async () => {
						events.push("insert_start");
						try {
							if (d) await d.promise;
						} finally {
							settledInsert = true;
							events.push("insert_settled");
						}
					});
				},
			}),
		}),
		update: () => ({
			set: () => ({
				where: () => {
					const d = opts.updateDeferred;
					return lazyThenable(async () => {
						events.push("update_start");
						try {
							if (d) await d.promise;
						} finally {
							settledUpdate = true;
							events.push("update_settled");
						}
					});
				},
			}),
		}),
	};
	const db = {
		transaction: async (fn: (txArg: typeof tx) => Promise<unknown>) => {
			try {
				return await fn(tx);
			} finally {
				txExited = true;
			}
		},
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
	return {
		db,
		events,
		forModes,
		get txExecuteCount() {
			return txExecuteCount;
		},
		get settledInsert() {
			return settledInsert;
		},
		get settledUpdate() {
			return settledUpdate;
		},
		get txExited() {
			return txExited;
		},
	};
}

const SAMPLE_OWN_TRADE: OwnOrderTrade = {
	tradeId: "trade-1",
	tokenId: "tok-a",
	side: "BUY",
	price: 0.47,
	shares: 5,
	feeRateBps: 0,
	role: "maker",
	matchTime: "2026-12-25T03:50:00.000Z",
	txHash: "0xtx1",
};

describe("order ledger fill-to-hedge hot-path RTT collapse", () => {
	it("updateStatus with trades uses single SELECT ... FOR UPDATE and pipelines insert + update", async () => {
		const ins = deferred();
		const upd = deferred();
		const harness = makeRttTestDb({
			current: {
				orderId: "ord-1",
				mode: "live",
				price: "0.47",
				shares: "5",
				feesUsdc: "0",
				attributes: { post_only: true, filled_size_usdc: 2.35 },
				status: "partial",
				billingAccountId: LIVE_ACCOUNT,
				createdByUserId: "user-1",
				marketId: "0xabc",
				algorithmId: "poly.market-maker.two-sided",
				configHash: "sha256:cfg",
				correlationId: "corr-1",
			},
			insertDeferred: ins,
			updateDeferred: upd,
		});
		const ledger = createOrderLedger({
			db: harness.db,
			hotDb: harness.db,
			readDb: harness.db,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		});

		const done = ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "ord-1",
			status: "filled",
			filled_size_usdc: 2.35,
			fill_price: 0.47,
			total_shares: 5,
			fees_usdc: 0,
			realized_fill_source: "clob_associated_trades",
			venue_fill_role: "maker",
			trades: [SAMPLE_OWN_TRADE],
			hot: true,
		});

		// Wait a microtask turn so the lazy QueryPromise thenables start inside Promise.allSettled.
		await Promise.resolve();
		await Promise.resolve();
		expect(harness.events).toEqual([
			"select_for_update",
			"insert_start",
			"update_start",
		]);
		expect(harness.txExecuteCount).toBe(0);
		expect(harness.forModes).toEqual(["update"]);

		ins.resolve();
		upd.resolve();
		await done;
		expect(harness.settledInsert).toBe(true);
		expect(harness.settledUpdate).toBe(true);
	});

	it("updateStatus drains both writes when insert rejects and prefers insert error over update error", async () => {
		const ins = deferred();
		const upd = deferred();
		const harness = makeRttTestDb({
			current: {
				orderId: "ord-1",
				mode: "live",
				price: "0.47",
				shares: "5",
				feesUsdc: "0",
				attributes: { post_only: true, filled_size_usdc: 2.35 },
				status: "partial",
				billingAccountId: LIVE_ACCOUNT,
				createdByUserId: "user-1",
				marketId: "0xabc",
				algorithmId: "poly.market-maker.two-sided",
				configHash: "sha256:cfg",
				correlationId: "corr-1",
			},
			insertDeferred: ins,
			updateDeferred: upd,
		});
		const ledger = createOrderLedger({
			db: harness.db,
			hotDb: harness.db,
			readDb: harness.db,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		});

		const done = ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "ord-1",
			status: "filled",
			filled_size_usdc: 2.35,
			fill_price: 0.47,
			total_shares: 5,
			fees_usdc: 0,
			realized_fill_source: "clob_associated_trades",
			venue_fill_role: "maker",
			trades: [SAMPLE_OWN_TRADE],
			hot: true,
		});

		const outcome = done.then(
			() => null,
			(err: unknown) => err,
		);
		await new Promise((r) => setImmediate(r));
		ins.reject(new Error("insert_boom"));
		await new Promise((r) => setImmediate(r));
		expect(harness.settledInsert).toBe(true);
		expect(harness.settledUpdate).toBe(false);
		expect(harness.txExited).toBe(false);
		upd.reject(new Error("25P02_aborted"));

		expect(await outcome).toMatchObject({ message: "insert_boom" });
		expect(harness.settledInsert).toBe(true);
		expect(harness.settledUpdate).toBe(true);
		expect(harness.txExited).toBe(true);
	});

	it("updateStatus drains both writes when only update rejects", async () => {
		const ins = deferred();
		const upd = deferred();
		const harness = makeRttTestDb({
			current: {
				orderId: "ord-1",
				mode: "live",
				price: "0.47",
				shares: "5",
				feesUsdc: "0",
				attributes: { post_only: true, filled_size_usdc: 2.35 },
				status: "partial",
				billingAccountId: LIVE_ACCOUNT,
				createdByUserId: "user-1",
				marketId: "0xabc",
				algorithmId: "poly.market-maker.two-sided",
				configHash: "sha256:cfg",
				correlationId: "corr-1",
			},
			insertDeferred: ins,
			updateDeferred: upd,
		});
		const ledger = createOrderLedger({
			db: harness.db,
			hotDb: harness.db,
			readDb: harness.db,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		});

		const done = ledger.updateStatus({
			client_order_id: "coid-1",
			order_id: "ord-1",
			status: "filled",
			filled_size_usdc: 2.35,
			fill_price: 0.47,
			total_shares: 5,
			fees_usdc: 0,
			realized_fill_source: "clob_associated_trades",
			venue_fill_role: "maker",
			trades: [SAMPLE_OWN_TRADE],
			hot: true,
		});

		const outcome = done.then(
			() => null,
			(err: unknown) => err,
		);
		await new Promise((r) => setImmediate(r));
		upd.reject(new Error("update_boom"));
		await new Promise((r) => setImmediate(r));
		expect(harness.settledUpdate).toBe(true);
		expect(harness.settledInsert).toBe(false);
		expect(harness.txExited).toBe(false);
		ins.resolve();

		expect(await outcome).toMatchObject({ message: "update_boom" });
		expect(harness.settledInsert).toBe(true);
		expect(harness.settledUpdate).toBe(true);
		expect(harness.txExited).toBe(true);
	});

	it("markOrderId slow path uses single SELECT ... FOR UPDATE with zero tx.execute calls", async () => {
		const harness = makeRttTestDb({
			current: {
				orderId: "ord-1",
				mode: "live",
				price: "0.47",
				shares: "0",
				feesUsdc: "0",
				attributes: { post_only: true },
				status: "open",
			},
		});
		const ledger = createOrderLedger({
			db: harness.db,
			hotDb: harness.db,
			readDb: harness.db,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		});

		await ledger.markOrderId({
			client_order_id: "coid-1",
			receipt: {
				order_id: "ord-1",
				status: "filled",
				filled_size_usdc: 2.35,
				fill_price: 0.47,
				total_shares: 5,
				fees_usdc: 0,
				submitted_at: "2026-12-25T03:50:00.000Z",
				attributes: {
					realizedFillSource: "clob_associated_trades",
					venueFillRole: "maker",
				},
			},
		});

		expect(harness.txExecuteCount).toBe(0);
		expect(harness.forModes).toEqual(["update"]);
		expect(harness.events).toEqual([
			"select_for_update",
			"update_start",
			"update_settled",
		]);
	});
});
