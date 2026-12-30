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
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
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

function sequentialSelectDb(responses: unknown[][]) {
	let idx = 0;
	const makeChain = () => {
		const chain: unknown = new Proxy(() => {}, {
			get: (_target, key) =>
				key === "then"
					? (
							ok: (value: unknown) => unknown,
							bad: (error: unknown) => unknown,
						) => Promise.resolve(responses[idx++] ?? []).then(ok, bad)
					: () => chain,
			apply: () => chain,
		});
		return chain;
	};
	return {
		select: () => makeChain(),
		execute: async () => [],
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
}

describe("order-ledger mode-agnostic SELL FIFO retirement (task.1791071408 Slice A)", () => {
	const since = new Date("2026-12-28T00:00:00.000Z");
	const nightSince = new Date("2026-12-28T12:00:00.000Z");

	it("retires paper SELL fills FIFO before merge reduction, keeps own_gross_total BUY-only, and tracks night realized loss by lotAt", async () => {
		const readDb = sequentialSelectDb([
			// 1. algorithmExposureWindowsQuery (summary row with sellShares > 0 and totalShares = 0 after pre-window BUY)
			[
				{
					marketId: "prediction-market:polymarket:0xcond1",
					tokenId: "101",
					totalShares: "5",
					totalUsdc: "2.5",
					nightShares: "0",
					nightUsdc: "0",
					ownShares: "5",
					ownUsdc: "2.5",
					sellShares: "10",
					hasConfirmedMerge: false,
				},
			],
			// 2. mode-agnostic SELL lot rows (paper pre-window BUY + in-window BUY + night SELL at a loss)
			[
				{
					marketId: "prediction-market:polymarket:0xcond1",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "BUY",
					clientOrderId: "c-pre-buy",
					shares: "5",
					lotUsdc: "3", // 0.60/sh
					lotAt: String(since.getTime() - 10_000),
					createdAt: new Date(since.getTime() - 10_000),
					inWindow: false,
				},
				{
					marketId: "prediction-market:polymarket:0xcond1",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "BUY",
					clientOrderId: "c-in-buy",
					shares: "5",
					lotUsdc: "2.5", // 0.50/sh
					lotAt: String(since.getTime() + 10_000),
					createdAt: new Date(since.getTime() + 10_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond1",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "SELL",
					clientOrderId: "c-night-sell",
					shares: "10",
					lotUsdc: "4.0", // sold 10 @ 0.40 -> retired cost 5.50 - proceeds 4.00 = +1.50 loss
					lotAt: String(nightSince.getTime() + 5_000),
					createdAt: new Date(nightSince.getTime() - 5_000), // lotAt decides night attribution
					inWindow: true,
				},
			],
		]);
		const ledger = createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "paper",
		});
		const windows = await ledger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: PAPER_ACCOUNT,
			created_by_user_id: "user-paper",
			algorithm_id: "poly.market-maker.two-sided",
			since,
			night_since: nightSince,
		});
		expect(windows?.total).toEqual([]);
		expect(windows?.night).toEqual([]);
		// own_gross_total stays BUY-only.
		expect(windows?.own_gross_total).toEqual([
			{
				market_id: "prediction-market:polymarket:0xcond1",
				token_id: "101",
				executed_shares: 5,
				executed_usdc: 2.5,
			},
		]);
		// Both total and night realized loss capture +1.50 because sellAtMs (lotAt) >= night_since.
		expect(windows?.merged_realized_loss_usd).toBeCloseTo(1.5, 9);
		expect(windows?.night_merged_realized_loss_usd).toBeCloseTo(1.5, 9);
	});

	it("clamps realized SELL loss >= 0 on anomalous BUY cost or missing SELL proceeds", async () => {
		const readDb = sequentialSelectDb([
			[
				{
					marketId: "prediction-market:polymarket:0xcond2",
					tokenId: "101",
					totalShares: "5",
					totalUsdc: "0",
					nightShares: "5",
					nightUsdc: "0",
					ownShares: "5",
					ownUsdc: "0",
					sellShares: "5",
					hasConfirmedMerge: false,
				},
			],
			[
				{
					marketId: "prediction-market:polymarket:0xcond2",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "BUY",
					clientOrderId: "c-bad-cost",
					shares: "5",
					lotUsdc: "0",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond2",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "SELL",
					clientOrderId: "c-sell",
					shares: "5",
					lotUsdc: "3",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
			],
		]);
		const ledger = createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "paper",
		});
		const windows = await ledger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: PAPER_ACCOUNT,
			created_by_user_id: "user-paper",
			algorithm_id: "poly.market-maker.two-sided",
			since,
			night_since: nightSince,
		});
		expect(windows?.merged_realized_loss_usd).toBe(0);
		expect(windows?.night_merged_realized_loss_usd).toBe(0);
	});

	it("preserves side across account-read merge adjustment and findPendingFillMarkers, and isolates paper SELL from live BUY", async () => {
		const readDb = sequentialSelectDb([
			// 1. accountReadStatement union (exposure row with sellShares=5 + open row with side=SELL)
			[
				{
					k: "e",
					mk: "prediction-market:polymarket:0xcond3",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "10",
					a3: "5",
					a4: "1",
					a5: "1000",
					a6: JSON.stringify([
						{ s: "5", u: "2.5", a: "100", c: "c-live-b" },
						{ s: "5", u: "2.5", a: "200", c: "c-paper-b" },
					]),
					a7: "5",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
				},
				{
					k: "o",
					mk: "prediction-market:polymarket:0xcond3",
					tg: "tgt-1",
					tk: "101",
					a1: "c-open-sell",
					a2: "fill-open-sell",
					a3: "ord-open-sell",
					a4: "open",
					a5: "1000",
					a6: "paper",
					a7: "0",
					a8: "2.85",
					a9: null,
					a10: "0.57",
					a11: "SELL",
				},
			],
			// 2. computeMarketSellAdjustments fill rows: live BUY 5 + paper BUY 5 + paper SELL 5
			[
				{
					marketId: "prediction-market:polymarket:0xcond3",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "100",
					createdAt: new Date(100),
				},
				{
					marketId: "prediction-market:polymarket:0xcond3",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "BUY",
					clientOrderId: "c-paper-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "200",
					createdAt: new Date(200),
				},
				{
					marketId: "prediction-market:polymarket:0xcond3",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "SELL",
					clientOrderId: "c-paper-s",
					shares: "5",
					lotUsdc: "2.85",
					lotAt: "300",
					createdAt: new Date(300),
				},
			],
			// 3. readConfirmedMergeJobsByCondition (live merge retires 2 of live BUY 5)
			[
				{
					id: "merge-1",
					conditionId: "0xcond3",
					yesPositionId: "101",
					noPositionId: "202",
					mergeAmountAtomic: "2000000",
					expectedUsdcAtomic: "2000000",
					confirmedAt: new Date(500),
				},
			],
			// 4. computeMarketMergeAdjustments live fill rows (101 live 5 + 202 live 5)
			[
				{
					marketId: "prediction-market:polymarket:0xcond3",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "100",
					createdAt: new Date(100),
				},
				{
					marketId: "prediction-market:polymarket:0xcond3",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-b2",
					shares: "5",
					lotUsdc: "2.0",
					lotAt: "150",
					createdAt: new Date(150),
				},
			],
			// 5. findPendingFillMarkers
			[
				{
					clientOrderId: "c-pfm-sell",
					orderId: "ord-pfm-sell",
					createdAt: new Date(400),
					tokenId: "101",
					side: "SELL",
					marker: { matched_shares: 3, limit_price: null, latest_at_ms: 450 },
				},
			],
		]);
		const ledger = createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "paper",
		});
		// Hold the single read slot briefly so exposure + open join one account-read batch.
		let releaseBlocker!: () => void;
		const blocker = new Promise<unknown[]>((resolve) => {
			releaseBlocker = () => resolve([]);
		});
		const origSelect = readDb.select;
		let firstCall = true;
		(readDb as unknown as { select: typeof readDb.select }).select = () => {
			if (firstCall) {
				firstCall = false;
				const held: unknown = new Proxy(() => {}, {
					get: (_target, key) =>
						key === "then"
							? (
									ok: (value: unknown) => unknown,
									bad: (error: unknown) => unknown,
								) => blocker.then(ok, bad)
							: () => held,
					apply: () => held,
				});
				return held as ReturnType<typeof origSelect>;
			}
			return origSelect();
		};
		const hold = ledger.readMakerMarketExposure?.({
			billing_account_id: "acct-other",
			created_by_user_id: "user-other",
			market_id: "prediction-market:polymarket:0xother",
		});
		const batched = Promise.all([
			ledger.readMakerMarketExposure?.({
				billing_account_id: PAPER_ACCOUNT,
				created_by_user_id: "user-paper",
				market_id: "prediction-market:polymarket:0xcond3",
				with_lots: true,
			}),
			ledger.findOpenForMakerMarket?.({
				billing_account_id: PAPER_ACCOUNT,
				created_by_user_id: "user-paper",
				target_id: "tgt-1",
				market_id: "prediction-market:polymarket:0xcond3",
				token_ids: ["101"],
			}),
		]);
		releaseBlocker();
		await hold;
		const [exposure, open] = await batched;
		// paper SELL retired paper BUY 5 -> live BUY 5 remained -> live merge retired 2 -> 3 left ($1.50)!
		expect(exposure?.[0]?.executed_shares).toBeCloseTo(3, 9);
		expect(exposure?.[0]?.executed_usdc).toBeCloseTo(1.5, 9);
		expect(exposure?.[0]?.applied_sell_client_order_ids).toEqual(["c-paper-s"]);
		expect(exposure?.[0]?.lots).toMatchObject([
			{ shares: 3, costUsdc: 1.5, clientOrderId: "c-live-b" },
		]);
		// side=SELL preserved in a[10] through both SELL and MERGE nextA rebuilds.
		expect(open?.[0]?.side).toBe("SELL");

		const markers = await ledger.findPendingFillMarkers?.({
			billing_account_id: PAPER_ACCOUNT,
			created_by_user_id: "user-paper",
			target_id: "tgt-1",
			market_id: "prediction-market:polymarket:0xcond3",
			mode: "paper",
		});
		expect(markers?.[0]?.side).toBe("SELL");
	});

	it("isolates foreign-algorithm, cross-target, and pre-window SELL fills in algorithmExposureWindowsImpl", async () => {
		// Case A: foreign algos (poly.rewards-maker with include_rewards_maker_open=false,
		// poly.late-settle, algorithm_id=null) and pre-window SELL are excluded from P/L & subtraction.
		const readDb = sequentialSelectDb([
			[
				{
					marketId: "prediction-market:polymarket:0xcond4",
					tokenId: "101",
					totalShares: "5",
					totalUsdc: "2.5",
					nightShares: "5",
					nightUsdc: "2.5",
					ownShares: "5",
					ownUsdc: "2.5",
					sellShares: "5",
					hasConfirmedMerge: false,
				},
			],
			[
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "BUY",
					clientOrderId: "c-own-pre",
					shares: "5",
					lotUsdc: "4.0",
					lotAt: String(since.getTime() - 20_000),
					createdAt: new Date(since.getTime() - 20_000),
					inWindow: false,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "SELL",
					clientOrderId: "c-own-pre-sell",
					shares: "5",
					lotUsdc: "1.0", // huge pre-window loss (-3.00) must NOT leak into window!
					lotAt: String(since.getTime() - 10_000),
					createdAt: new Date(since.getTime() - 10_000),
					inWindow: false,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "BUY",
					clientOrderId: "c-own-in",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				// Foreign algorithms with large losses:
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-1",
					algorithmId: "poly.rewards-maker",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-rew-b",
					shares: "5",
					lotUsdc: "4.5",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-1",
					algorithmId: "poly.rewards-maker",
					tokenId: "101",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-rew-s",
					shares: "5",
					lotUsdc: "1.0",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-late",
					algorithmId: "poly.late-settle",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-late-b",
					shares: "5",
					lotUsdc: "4.5",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-late",
					algorithmId: "poly.late-settle",
					tokenId: "101",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-late-s",
					shares: "5",
					lotUsdc: "0.5",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-copy",
					algorithmId: null,
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-copy-b",
					shares: "5",
					lotUsdc: "4.0",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4",
					targetId: "tgt-copy",
					algorithmId: null,
					tokenId: "101",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-copy-s",
					shares: "5",
					lotUsdc: "0.5",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
			],
		]);
		const ledger = createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "paper",
		});
		const windows = await ledger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: PAPER_ACCOUNT,
			created_by_user_id: "user-paper",
			algorithm_id: "poly.market-maker.two-sided",
			since,
			night_since: nightSince,
		});
		expect(windows?.total).toEqual([
			{
				market_id: "prediction-market:polymarket:0xcond4",
				token_id: "101",
				executed_shares: 5,
				executed_usdc: 2.5,
			},
		]);
		expect(windows?.night).toEqual(windows?.total);
		expect(windows?.merged_realized_loss_usd).toBeUndefined();
		expect(windows?.night_merged_realized_loss_usd).toBeUndefined();

		// Case B: two different targets under the SAME algorithm fail closed (merge_attribution_ambiguous).
		const ambigDb = sequentialSelectDb([
			[
				{
					marketId: "prediction-market:polymarket:0xcond4b",
					tokenId: "101",
					totalShares: "10",
					totalUsdc: "5",
					nightShares: "10",
					nightUsdc: "5",
					ownShares: "10",
					ownUsdc: "5",
					sellShares: "5",
					hasConfirmedMerge: false,
				},
			],
			[
				{
					marketId: "prediction-market:polymarket:0xcond4b",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "BUY",
					clientOrderId: "c-t1-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4b",
					targetId: "tgt-2",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "BUY",
					clientOrderId: "c-t2-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond4b",
					targetId: "tgt-2",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "paper",
					side: "SELL",
					clientOrderId: "c-t2-s",
					shares: "5",
					lotUsdc: "1.0",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
			],
		]);
		const ambigLedger = createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb: ambigDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "paper",
		});
		const ambigWindows = await ambigLedger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: PAPER_ACCOUNT,
			created_by_user_id: "user-paper",
			algorithm_id: "poly.market-maker.two-sided",
			since,
			night_since: nightSince,
		});
		expect(ambigWindows?.total[0]?.executed_shares).toBe(10);
		expect(ambigWindows?.merged_realized_loss_usd).toBeUndefined();
	});

	it("pre-retires only holder live SELLs before confirmed merge in windows and marketExposureImpl", async () => {
		// live BUY 5 A ($2.50) + live BUY 5 B ($2.00) + own live SELL 3 A ($1.80 -> profit -0.30)
		// + foreign target live SELL 2 B ($0.50 -> must NOT retire B!) + confirmed merge 5 pairs:
		// Post-SELL live lots are 2 A + 5 B -> merge retires min(2, 5) = 2 pairs ($1.00 + $0.80 - $2.00 = -0.20)
		// Total remaining: 0 A, 3 B ($1.20); combined realized loss = -0.50 (profit).
		const winDb = sequentialSelectDb([
			// 1. summary rows
			[
				{
					marketId: "prediction-market:polymarket:0xcond5",
					tokenId: "101",
					totalShares: "5",
					totalUsdc: "2.5",
					nightShares: "5",
					nightUsdc: "2.5",
					ownShares: "5",
					ownUsdc: "2.5",
					sellShares: "3",
					hasConfirmedMerge: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					tokenId: "202",
					totalShares: "5",
					totalUsdc: "2.0",
					nightShares: "5",
					nightUsdc: "2.0",
					ownShares: "5",
					ownUsdc: "2.0",
					sellShares: "0",
					hasConfirmedMerge: true,
				},
			],
			// 2. sellLotRows (own SELL 3 A + foreign SELL 2 B)
			[
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-a-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-a-s",
					shares: "3",
					lotUsdc: "1.8",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-b-b",
					shares: "5",
					lotUsdc: "2.0",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-other",
					algorithmId: "poly.late-settle",
					tokenId: "202",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-foreign-b-s",
					shares: "2",
					lotUsdc: "0.5",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
			],
			// 3. confirmed merge jobs (5 pairs)
			[
				{
					id: "merge-5",
					conditionId: "0xcond5",
					yesPositionId: "101",
					noPositionId: "202",
					mergeAmountAtomic: "5000000",
					expectedUsdcAtomic: "5000000",
					confirmedAt: new Date(nightSince.getTime() + 3_000),
				},
			],
			// 4. live merge lotRows (same including foreign SELL 2 B)
			[
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-a-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-a-s",
					shares: "3",
					lotUsdc: "1.8",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-b-b",
					shares: "5",
					lotUsdc: "2.0",
					lotAt: String(nightSince.getTime() + 1_000),
					createdAt: new Date(nightSince.getTime() + 1_000),
					inWindow: true,
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-other",
					algorithmId: "poly.late-settle",
					tokenId: "202",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-foreign-b-s",
					shares: "2",
					lotUsdc: "0.5",
					lotAt: String(nightSince.getTime() + 2_000),
					createdAt: new Date(nightSince.getTime() + 2_000),
					inWindow: true,
				},
			],
		]);
		const winLedger = createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb: winDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		});
		const win = await winLedger.readMakerAlgorithmExposureWindows?.({
			billing_account_id: LIVE_ACCOUNT,
			created_by_user_id: "user-live",
			algorithm_id: "poly.market-maker.two-sided",
			since,
			night_since: nightSince,
		});
		expect(win?.total).toEqual([
			{
				market_id: "prediction-market:polymarket:0xcond5",
				token_id: "202",
				executed_shares: 3,
				executed_usdc: expect.closeTo(1.2, 9),
			},
		]);
		expect(win?.merged_realized_loss_usd).toBeCloseTo(-0.5, 9);
		expect(win?.night_merged_realized_loss_usd).toBeCloseTo(-0.5, 9);

		// Direct `forTenant().marketExposure()` (`marketExposureImpl`): paper SELL retires
		// paper BUY before merge pass, foreign live SELL does NOT retire holder's live BUY.
		const expInnerDb = sequentialSelectDb([
			// 1. marketExposureImpl group query
			[
				{
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					executedShares: "5",
					executedUsdc: "2.5",
					sellShares: "3",
					openOrders: "0",
					lastIncrease: "1000",
					lots: [{ s: "5", u: "2.5", a: "1000", c: "c-a-b" }],
				},
				{
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					executedShares: "5",
					executedUsdc: "2.0",
					sellShares: "0",
					openOrders: "0",
					lastIncrease: "1000",
					lots: [{ s: "5", u: "2.0", a: "1000", c: "c-b-b" }],
				},
			],
			// 2. computeMarketSellAdjustments
			[
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-a-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "1000",
					createdAt: new Date(1000),
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-a-s",
					shares: "3",
					lotUsdc: "1.8",
					lotAt: "2000",
					createdAt: new Date(2000),
				},
			],
			// 3. readConfirmedMergeJobsByCondition (merge 5 pairs)
			[
				{
					id: "merge-5",
					conditionId: "0xcond5",
					yesPositionId: "101",
					noPositionId: "202",
					mergeAmountAtomic: "5000000",
					expectedUsdcAtomic: "5000000",
					confirmedAt: new Date(3000),
				},
			],
			// 4. computeMarketMergeAdjustments (includes foreign live SELL 2 B)
			[
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-a-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "1000",
					createdAt: new Date(1000),
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-a-s",
					shares: "3",
					lotUsdc: "1.8",
					lotAt: "2000",
					createdAt: new Date(2000),
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-b-b",
					shares: "5",
					lotUsdc: "2.0",
					lotAt: "1000",
					createdAt: new Date(1000),
				},
				{
					marketId: "prediction-market:polymarket:0xcond5",
					targetId: "tgt-other",
					algorithmId: "poly.late-settle",
					tokenId: "202",
					mode: "live",
					side: "SELL",
					clientOrderId: "c-foreign-b-s",
					shares: "2",
					lotUsdc: "0.5",
					lotAt: "2000",
					createdAt: new Date(2000),
				},
			],
		]);
		const appDb = {
			transaction: async <T>(fn: (tx: typeof expInnerDb) => Promise<T>) =>
				fn(expInnerDb),
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const tenantLedger = createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb: expInnerDb,
			appDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		}).forTenant({
			billing_account_id: LIVE_ACCOUNT,
			created_by_user_id: "00000000-0000-4000-8000-000000000001",
		});
		const rows = await tenantLedger.marketExposure(
			"prediction-market:polymarket:0xcond5",
			{ with_lots: true },
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			token_id: "202",
			executed_shares: 3,
			executed_usdc: expect.closeTo(1.2, 9),
			lots: [
				{ shares: 3, costUsdc: expect.closeTo(1.2, 9), clientOrderId: "c-b-b" },
			],
		});
	});

	it("preserves flat post-SELL rows with FIFO BUY retired cost only for with_sell_retirements callers (story.5069)", async () => {
		const marketId = "prediction-market:polymarket:0xcond6";
		const fillRows = [
			{
				marketId,
				targetId: "tgt-1",
				algorithmId: "poly.market-maker.two-sided",
				tokenId: "101",
				mode: "live",
				side: "BUY",
				clientOrderId: "c-b",
				shares: "5",
				lotUsdc: "2.0",
				lotAt: "1000",
				createdAt: new Date(1000),
			},
			{
				marketId,
				targetId: "tgt-1",
				algorithmId: "poly.market-maker.two-sided",
				tokenId: "101",
				mode: "live",
				side: "SELL",
				clientOrderId: "c-s",
				shares: "5",
				lotUsdc: "3.0", // SELL proceeds, NOT FIFO BUY cost basis (2.0)
				lotAt: "2000",
				createdAt: new Date(2000),
			},
		];

		// 1. Batched readMakerMarketExposure: strict caller receives flat retired row;
		//    non-strict caller in the exact same batch drops it (ABSENT_IS_OLD).
		const batchDb = sequentialSelectDb([
			[
				{
					k: "e",
					mk: marketId,
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "5",
					a3: "2.0",
					a4: "0",
					a5: "1000",
					a6: JSON.stringify([{ s: "5", u: "2.0", a: "1000", c: "c-b" }]),
					a7: "5",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
				},
			],
			fillRows,
			[],
		]);
		const batchLedger = createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb: batchDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		});
		let releaseBlocker!: () => void;
		const blocker = new Promise<unknown[]>((resolve) => {
			releaseBlocker = () => resolve([]);
		});
		const origSelect = batchDb.select;
		let firstCall = true;
		(batchDb as unknown as { select: typeof batchDb.select }).select = () => {
			if (firstCall) {
				firstCall = false;
				const held: unknown = new Proxy(() => {}, {
					get: (_target, key) =>
						key === "then"
							? (
									ok: (value: unknown) => unknown,
									bad: (error: unknown) => unknown,
								) => blocker.then(ok, bad)
							: () => held,
					apply: () => held,
				});
				return held as ReturnType<typeof origSelect>;
			}
			return origSelect();
		};
		const hold = batchLedger.readMakerMarketExposure?.({
			billing_account_id: "acct-other",
			created_by_user_id: "user-other",
			market_id: "prediction-market:polymarket:0xother6",
		});
		const batched = Promise.all([
			batchLedger.readMakerMarketExposure?.({
				billing_account_id: LIVE_ACCOUNT,
				created_by_user_id: "user-live",
				market_id: marketId,
				with_lots: true,
				with_sell_retirements: true,
			}),
			batchLedger.readMakerMarketExposure?.({
				billing_account_id: LIVE_ACCOUNT,
				created_by_user_id: "user-live",
				market_id: marketId,
				with_lots: true,
			}),
		]);
		releaseBlocker();
		await hold;
		const [strictRows, plainRows] = await batched;
		expect(strictRows).toHaveLength(1);
		expect(strictRows?.[0]).toMatchObject({
			token_id: "101",
			executed_shares: 0,
			executed_usdc: 0,
			applied_sell_client_order_ids: ["c-s"],
			retired_sell_shares: 5,
			retired_sell_cost_usdc: 2.0,
			last_sell_at_ms: 2000,
		});
		expect(plainRows).toEqual([]);

		// 2. Direct forTenant().marketExposure(): strict preserves flat row, plain drops it.
		const makeDirectLedger = () => {
			const directDb = sequentialSelectDb([
				[
					{
						targetId: "tgt-1",
						algorithmId: "poly.market-maker.two-sided",
						tokenId: "101",
						executedShares: "5",
						executedUsdc: "2.0",
						sellShares: "5",
						openOrders: "0",
						lastIncrease: "1000",
						lots: [{ s: "5", u: "2.0", a: "1000", c: "c-b" }],
					},
				],
				fillRows,
				[],
			]);
			const appDb = {
				transaction: async <T>(fn: (tx: typeof directDb) => Promise<T>) =>
					fn(directDb),
			} as unknown as PostgresJsDatabase<Record<string, unknown>>;
			return createOrderLedger({
				db: {} as PostgresJsDatabase<Record<string, unknown>>,
				hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
				readDb: directDb,
				appDb,
				makerReadConcurrency: 1,
				logger: silentLogger(),
				resolveExecutionMode: async () => "live",
			}).forTenant({
				billing_account_id: LIVE_ACCOUNT,
				created_by_user_id: "00000000-0000-4000-8000-000000000001",
			});
		};

		const directStrict = await makeDirectLedger().marketExposure(marketId, {
			with_lots: true,
			with_sell_retirements: true,
		});
		expect(directStrict).toHaveLength(1);
		expect(directStrict[0]).toMatchObject({
			token_id: "101",
			executed_shares: 0,
			executed_usdc: 0,
			applied_sell_client_order_ids: ["c-s"],
			retired_sell_shares: 5,
			retired_sell_cost_usdc: 2.0,
			last_sell_at_ms: 2000,
		});
		const directPlain = await makeDirectLedger().marketExposure(marketId, {
			with_lots: true,
		});
		expect(directPlain).toEqual([]);
	});
});

function countingSequentialSelectDb(responses: unknown[][]) {
	let idx = 0;
	let selectCalls = 0;
	const whereArgs: unknown[] = [];
	const makeChain = () => {
		const chain: unknown = new Proxy(() => {}, {
			get: (_target, key) => {
				if (key === "then") {
					return (
						ok: (value: unknown) => unknown,
						bad: (error: unknown) => unknown,
					) => Promise.resolve(responses[idx++] ?? []).then(ok, bad);
				}
				if (key === "where") {
					return (arg: unknown) => {
						whereArgs.push(arg);
						return chain;
					};
				}
				return () => chain;
			},
			apply: () => chain,
		});
		return chain;
	};
	const db = {
		select: () => {
			selectCalls += 1;
			return makeChain();
		},
		execute: async () => [],
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
	return {
		db,
		getSelectCalls: () => selectCalls,
		whereArgs,
	};
}

describe("bug.5379 account_batch poly_merge_jobs live-row gating", () => {
	const makeBatchLedger = (
		readDb: PostgresJsDatabase<Record<string, unknown>>,
	) =>
		createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "paper",
		});

	const makeDirectLedger = (
		directDb: PostgresJsDatabase<Record<string, unknown>>,
	) => {
		const appDb = {
			transaction: async <T>(fn: (tx: typeof directDb) => Promise<T>) =>
				fn(directDb),
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		return createOrderLedger({
			db: {} as PostgresJsDatabase<Record<string, unknown>>,
			hotDb: {} as PostgresJsDatabase<Record<string, unknown>>,
			readDb: directDb,
			appDb,
			makerReadConcurrency: 1,
			logger: silentLogger(),
			resolveExecutionMode: async () => "live",
		}).forTenant({
			billing_account_id: LIVE_ACCOUNT,
			created_by_user_id: "00000000-0000-4000-8000-000000000001",
		});
	};

	it("skips poly_merge_jobs on paper-only account_batch (lv='0')", async () => {
		const mocked = countingSequentialSelectDb([
			[
				{
					k: "e",
					mk: "prediction-market:polymarket:0xpaperonly",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "8",
					a3: "4.0",
					a4: "0",
					a5: "1000",
					a6: null,
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "0",
				},
			],
		]);
		const rows = await makeBatchLedger(mocked.db).readMakerMarketExposure?.({
			billing_account_id: PAPER_ACCOUNT,
			created_by_user_id: "user-paper",
			market_id: "prediction-market:polymarket:0xpaperonly",
		});
		expect(mocked.getSelectCalls()).toBe(1);
		expect(rows).toEqual([
			{
				target_id: "tgt-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: "101",
				executed_shares: 8,
				executed_usdc: 4,
				open_orders: 0,
				last_fill_increase_ms: 1000,
			},
		]);
	});

	it("skips poly_merge_jobs on unfilled live market (lv='0', open_orders>0)", async () => {
		const mocked = countingSequentialSelectDb([
			[
				{
					k: "e",
					mk: "prediction-market:polymarket:0xunfilled",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "0",
					a3: "0",
					a4: "2",
					a5: null,
					a6: null,
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "0",
				},
			],
		]);
		const rows = await makeBatchLedger(mocked.db).readMakerMarketExposure?.({
			billing_account_id: LIVE_ACCOUNT,
			created_by_user_id: "user-live",
			market_id: "prediction-market:polymarket:0xunfilled",
		});
		expect(mocked.getSelectCalls()).toBe(1);
		expect(rows).toEqual([
			{
				target_id: "tgt-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: "101",
				executed_shares: 0,
				executed_usdc: 0,
				open_orders: 2,
			},
		]);
	});

	it("runs poly_merge_jobs on live-only account_batch (lv='1') and retires confirmed merges", async () => {
		const mocked = countingSequentialSelectDb([
			[
				{
					k: "e",
					mk: "prediction-market:polymarket:0xliveonly",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "5",
					a3: "2.5",
					a4: "0",
					a5: "1000",
					a6: JSON.stringify([{ s: "5", u: "2.5", a: "100", c: "c-live-y" }]),
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "1",
				},
			],
			[
				{
					id: "merge-live-1",
					conditionId: "0xliveonly",
					yesPositionId: "101",
					noPositionId: "202",
					mergeAmountAtomic: "2000000",
					expectedUsdcAtomic: "2000000",
					confirmedAt: new Date(500),
				},
			],
			[
				{
					marketId: "prediction-market:polymarket:0xliveonly",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-y",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "100",
					createdAt: new Date(100),
				},
				{
					marketId: "prediction-market:polymarket:0xliveonly",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-n",
					shares: "5",
					lotUsdc: "2.0",
					lotAt: "150",
					createdAt: new Date(150),
				},
			],
		]);
		const rows = await makeBatchLedger(mocked.db).readMakerMarketExposure?.({
			billing_account_id: LIVE_ACCOUNT,
			created_by_user_id: "user-live",
			market_id: "prediction-market:polymarket:0xliveonly",
			with_lots: true,
		});
		expect(mocked.getSelectCalls()).toBe(3);
		expect(rows).toEqual([
			{
				target_id: "tgt-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: "101",
				executed_shares: 3,
				executed_usdc: 1.5,
				open_orders: 0,
				last_fill_increase_ms: 1000,
				lots: [
					{ shares: 3, costUsdc: 1.5, atMs: 100, clientOrderId: "c-live-y" },
				],
			},
		]);
	});

	it("runs poly_merge_jobs on mixed live+paper row (lv='1'), retires live shares only, and fail-closes lots", async () => {
		const mocked = countingSequentialSelectDb([
			[
				{
					k: "e",
					mk: "prediction-market:polymarket:0xmixedrow",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "10",
					a3: "5.0",
					a4: "0",
					a5: "1000",
					a6: JSON.stringify([
						{ s: "5", u: "2.5", a: "100", c: "c-live-b" },
						{ s: "5", u: "2.5", a: "200", c: "c-paper-b" },
					]),
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "1",
				},
			],
			[
				{
					id: "merge-mix-1",
					conditionId: "0xmixedrow",
					yesPositionId: "101",
					noPositionId: "202",
					mergeAmountAtomic: "2000000",
					expectedUsdcAtomic: "2000000",
					confirmedAt: new Date(500),
				},
			],
			[
				{
					marketId: "prediction-market:polymarket:0xmixedrow",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-b",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "100",
					createdAt: new Date(100),
				},
				{
					marketId: "prediction-market:polymarket:0xmixedrow",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-n",
					shares: "5",
					lotUsdc: "2.0",
					lotAt: "150",
					createdAt: new Date(150),
				},
			],
		]);
		const rows = await makeBatchLedger(mocked.db).readMakerMarketExposure?.({
			billing_account_id: LIVE_ACCOUNT,
			created_by_user_id: "user-live",
			market_id: "prediction-market:polymarket:0xmixedrow",
			with_lots: true,
		});
		expect(mocked.getSelectCalls()).toBe(3);
		expect(rows).toEqual([
			{
				target_id: "tgt-1",
				algorithm_id: "poly.market-maker.two-sided",
				token_id: "101",
				executed_shares: 8,
				executed_usdc: 4,
				open_orders: 0,
				last_fill_increase_ms: 1000,
			},
		]);
		expect(rows?.[0]?.lots).toBeUndefined();
	});

	it("passes only lv='1' conditions in a mixed account batch and skips lv='0' markets", async () => {
		const mocked = countingSequentialSelectDb([
			[
				{
					k: "e",
					mk: "prediction-market:polymarket:0xconda",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "5",
					a3: "2.5",
					a4: "0",
					a5: "1000",
					a6: null,
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "1",
				},
				{
					k: "e",
					mk: "prediction-market:polymarket:0xcondb",
					tg: "tgt-1",
					tk: "303",
					a1: "poly.market-maker.two-sided",
					a2: "7",
					a3: "3.5",
					a4: "0",
					a5: "1000",
					a6: null,
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "0",
				},
			],
			[
				{
					id: "merge-a",
					conditionId: "0xconda",
					yesPositionId: "101",
					noPositionId: "202",
					mergeAmountAtomic: "1000000",
					expectedUsdcAtomic: "1000000",
					confirmedAt: new Date(500),
				},
			],
			[
				{
					marketId: "prediction-market:polymarket:0xconda",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-a-y",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "100",
					createdAt: new Date(100),
				},
				{
					marketId: "prediction-market:polymarket:0xconda",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-a-n",
					shares: "5",
					lotUsdc: "2.0",
					lotAt: "150",
					createdAt: new Date(150),
				},
			],
		]);
		const ledger = makeBatchLedger(mocked.db);
		let releaseBlocker!: () => void;
		const blocker = new Promise<unknown[]>((resolve) => {
			releaseBlocker = () => resolve([]);
		});
		const origSelect = mocked.db.select;
		let firstCall = true;
		(mocked.db as unknown as { select: typeof mocked.db.select }).select =
			() => {
				if (firstCall) {
					firstCall = false;
					const held: unknown = new Proxy(() => {}, {
						get: (_target, key) =>
							key === "then"
								? (
										ok: (value: unknown) => unknown,
										bad: (error: unknown) => unknown,
									) => blocker.then(ok, bad)
								: () => held,
						apply: () => held,
					});
					return held as ReturnType<typeof origSelect>;
				}
				return origSelect();
			};
		const hold = ledger.readMakerMarketExposure?.({
			billing_account_id: "acct-hold",
			created_by_user_id: "user-hold",
			market_id: "prediction-market:polymarket:0xhold",
		});
		const both = Promise.all([
			ledger.readMakerMarketExposure?.({
				billing_account_id: LIVE_ACCOUNT,
				created_by_user_id: "user-live",
				market_id: "prediction-market:polymarket:0xconda",
			}),
			ledger.readMakerMarketExposure?.({
				billing_account_id: LIVE_ACCOUNT,
				created_by_user_id: "user-live",
				market_id: "prediction-market:polymarket:0xcondb",
			}),
		]);
		releaseBlocker();
		await hold;
		const [rowsA, rowsB] = await both;
		expect(mocked.getSelectCalls()).toBe(3);
		const mergeQueryParams = new PgDialect().sqlToQuery(
			mocked.whereArgs[1] as SQL,
		).params;
		expect(mergeQueryParams).toContain("0xconda");
		expect(mergeQueryParams).not.toContain("0xcondb");
		expect(rowsA?.[0]).toMatchObject({ executed_shares: 4, executed_usdc: 2 });
		expect(rowsB?.[0]).toMatchObject({
			executed_shares: 7,
			executed_usdc: 3.5,
		});
	});

	it("keeps mixed-prefix market_id rows consistent: retires only lv='1' row and leaves lv='0' paper row untouched (Note 5)", async () => {
		const mocked = countingSequentialSelectDb([
			[
				{
					k: "e",
					mk: "0xcondmix",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "5",
					a3: "2.5",
					a4: "0",
					a5: "1000",
					a6: null,
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "0",
				},
				{
					k: "e",
					mk: "prediction-market:polymarket:0xcondmix",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "5",
					a3: "2.5",
					a4: "0",
					a5: "1000",
					a6: null,
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "1",
				},
			],
			[
				{
					id: "merge-prefix",
					conditionId: "0xcondmix",
					yesPositionId: "101",
					noPositionId: "202",
					mergeAmountAtomic: "2000000",
					expectedUsdcAtomic: "2000000",
					confirmedAt: new Date(500),
				},
			],
			[
				{
					marketId: "prediction-market:polymarket:0xcondmix",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "101",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-y",
					shares: "5",
					lotUsdc: "2.5",
					lotAt: "100",
					createdAt: new Date(100),
				},
				{
					marketId: "prediction-market:polymarket:0xcondmix",
					targetId: "tgt-1",
					algorithmId: "poly.market-maker.two-sided",
					tokenId: "202",
					mode: "live",
					side: "BUY",
					clientOrderId: "c-live-n",
					shares: "5",
					lotUsdc: "2.0",
					lotAt: "150",
					createdAt: new Date(150),
				},
			],
		]);
		const ledger = makeBatchLedger(mocked.db);
		let releaseBlocker!: () => void;
		const blocker = new Promise<unknown[]>((resolve) => {
			releaseBlocker = () => resolve([]);
		});
		const origSelect = mocked.db.select;
		let firstCall = true;
		(mocked.db as unknown as { select: typeof mocked.db.select }).select =
			() => {
				if (firstCall) {
					firstCall = false;
					const held: unknown = new Proxy(() => {}, {
						get: (_target, key) =>
							key === "then"
								? (
										ok: (value: unknown) => unknown,
										bad: (error: unknown) => unknown,
									) => blocker.then(ok, bad)
								: () => held,
						apply: () => held,
					});
					return held as ReturnType<typeof origSelect>;
				}
				return origSelect();
			};
		const hold = ledger.readMakerMarketExposure?.({
			billing_account_id: "acct-hold",
			created_by_user_id: "user-hold",
			market_id: "prediction-market:polymarket:0xhold",
		});
		const both = Promise.all([
			ledger.readMakerMarketExposure?.({
				billing_account_id: LIVE_ACCOUNT,
				created_by_user_id: "user-live",
				market_id: "0xcondmix",
			}),
			ledger.readMakerMarketExposure?.({
				billing_account_id: LIVE_ACCOUNT,
				created_by_user_id: "user-live",
				market_id: "prediction-market:polymarket:0xcondmix",
			}),
		]);
		releaseBlocker();
		await hold;
		const [paperUnprefixed, livePrefixed] = await both;
		expect(paperUnprefixed?.[0]).toMatchObject({
			executed_shares: 5,
			executed_usdc: 2.5,
		});
		expect(livePrefixed?.[0]).toMatchObject({
			executed_shares: 3,
			executed_usdc: 1.5,
		});
	});

	it("preserves lv='1' across sell retirement so confirmed merges still retire remaining live lots", async () => {
		const liveRows = [
			{
				marketId: "prediction-market:polymarket:0xsellmerge",
				targetId: "tgt-1",
				algorithmId: "poly.market-maker.two-sided",
				tokenId: "101",
				mode: "live",
				side: "BUY",
				clientOrderId: "c-live-y",
				shares: "5",
				lotUsdc: "2.5",
				lotAt: "100",
				createdAt: new Date(100),
			},
			{
				marketId: "prediction-market:polymarket:0xsellmerge",
				targetId: "tgt-1",
				algorithmId: "poly.market-maker.two-sided",
				tokenId: "101",
				mode: "live",
				side: "SELL",
				clientOrderId: "c-live-s",
				shares: "2",
				lotUsdc: "1.2",
				lotAt: "200",
				createdAt: new Date(200),
			},
			{
				marketId: "prediction-market:polymarket:0xsellmerge",
				targetId: "tgt-1",
				algorithmId: "poly.market-maker.two-sided",
				tokenId: "202",
				mode: "live",
				side: "BUY",
				clientOrderId: "c-live-n",
				shares: "5",
				lotUsdc: "2.0",
				lotAt: "150",
				createdAt: new Date(150),
			},
		];
		const mocked = countingSequentialSelectDb([
			[
				{
					k: "e",
					mk: "prediction-market:polymarket:0xsellmerge",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "5",
					a3: "2.5",
					a4: "0",
					a5: "1000",
					a6: JSON.stringify([{ s: "5", u: "2.5", a: "100", c: "c-live-y" }]),
					a7: "2",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
					lv: "1",
				},
			],
			liveRows,
			[
				{
					id: "merge-sm-1",
					conditionId: "0xsellmerge",
					yesPositionId: "101",
					noPositionId: "202",
					mergeAmountAtomic: "1000000",
					expectedUsdcAtomic: "1000000",
					confirmedAt: new Date(500),
				},
			],
			liveRows,
		]);
		const rows = await makeBatchLedger(mocked.db).readMakerMarketExposure?.({
			billing_account_id: LIVE_ACCOUNT,
			created_by_user_id: "user-live",
			market_id: "prediction-market:polymarket:0xsellmerge",
			with_lots: true,
		});
		expect(mocked.getSelectCalls()).toBe(4);
		expect(rows?.[0]).toMatchObject({
			executed_shares: 2,
			executed_usdc: 1,
		});
	});

	it("fails closed on legacy mock omitting lv (undefined) and still runs poly_merge_jobs", async () => {
		const mocked = countingSequentialSelectDb([
			[
				{
					k: "e",
					mk: "prediction-market:polymarket:0xlegacy",
					tg: "tgt-1",
					tk: "101",
					a1: "poly.market-maker.two-sided",
					a2: "5",
					a3: "2.5",
					a4: "0",
					a5: "1000",
					a6: null,
					a7: "0",
					a8: null,
					a9: null,
					a10: null,
					a11: null,
				},
			],
			[],
		]);
		const rows = await makeBatchLedger(mocked.db).readMakerMarketExposure?.({
			billing_account_id: LIVE_ACCOUNT,
			created_by_user_id: "user-live",
			market_id: "prediction-market:polymarket:0xlegacy",
		});
		expect(mocked.getSelectCalls()).toBe(2);
		expect(rows?.[0]).toMatchObject({ executed_shares: 5, executed_usdc: 2.5 });
	});

	it("gates poly_merge_jobs in marketExposureImpl on hasLiveExposure (false/'f' skip; true/undefined run)", async () => {
		const baseRow = {
			targetId: "tgt-1",
			algorithmId: "poly.market-maker.two-sided",
			tokenId: "101",
			executedShares: "5",
			executedUsdc: "2.5",
			sellShares: "0",
			openOrders: "0",
			lastIncrease: "1000",
		};
		for (const flag of [false, "f"] as const) {
			const mocked = countingSequentialSelectDb([
				[{ ...baseRow, hasLiveExposure: flag }],
			]);
			const rows = await makeDirectLedger(mocked.db).marketExposure(
				"prediction-market:polymarket:0xpaperdirect",
			);
			expect(mocked.getSelectCalls()).toBe(1);
			expect(rows[0]).toMatchObject({ executed_shares: 5, executed_usdc: 2.5 });
		}
		for (const flag of [true, undefined] as const) {
			const mocked = countingSequentialSelectDb([
				[
					flag === undefined
						? { ...baseRow }
						: { ...baseRow, hasLiveExposure: flag },
				],
				[],
			]);
			const rows = await makeDirectLedger(mocked.db).marketExposure(
				"prediction-market:polymarket:0xlivedirect",
			);
			expect(mocked.getSelectCalls()).toBe(2);
			expect(rows[0]).toMatchObject({ executed_shares: 5, executed_usdc: 2.5 });
		}
	});
});
