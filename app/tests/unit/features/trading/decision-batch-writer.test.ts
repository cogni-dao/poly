// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Batched decision-row writer (task.1791071088, maker-ledger-lane decision 3)
 * and the quote family's trading-pool ledger writes (decision 2): flush
 * cadence, one statement per account, failure isolation, a bounded statement
 * rate, and the pending row's tenant, family and (token, level) backstop.
 */

import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import type { Logger } from "pino";
import { describe, expect, it } from "vitest";

import {
	createDecisionBatchWriter,
	DECISION_BATCH_DEFAULTS,
} from "@/features/trading/decision-batch-writer";
import { createOrderLedger } from "@/features/trading/order-ledger";
import {
	AlreadyRestingError,
	type DecisionBatchRow,
	type QuotePendingInput,
} from "@/features/trading/order-ledger.types";

const silent = {
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	child() {
		return silent;
	},
};

function row(billing: string, n: number): DecisionBatchRow {
	return {
		tenant: {
			billing_account_id: billing,
			created_by_user_id: `user-${billing}`,
		},
		mode: "live",
		decision: {
			target_id: "7e0c3c2e-6a43-5f51-9d3a-0b8f3c1d2e4f",
			fill_id: `session-${billing}:decision:${n}`,
			outcome: "placed",
			reason: "quoted",
			intent: {},
			receipt: null,
			decided_at: new Date(0),
			lineage: {
				algorithm_id: "poly.market-maker.two-sided",
				algorithm_version_id: `sha256:${"b".repeat(64)}`,
				config_hash: `sha256:${"c".repeat(64)}`,
				input_snapshot_id: `sha256:${"a".repeat(64)}`,
				assignment_id: "assignment-1",
				correlation_id: `session-${billing}:${n}`,
			},
		},
		input_snapshot: null,
	};
}

/** A fake timer the test fires by hand. */
function fakeTimers() {
	const pending = new Map<number, () => void>();
	const delays: number[] = [];
	let next = 1;
	return {
		setTimeout: ((fn: () => void, ms?: number) => {
			const id = next++;
			pending.set(id, fn);
			delays.push(ms ?? 0);
			return id;
		}) as unknown as typeof globalThis.setTimeout,
		clearTimeout: ((id: number) => {
			pending.delete(id);
		}) as unknown as typeof globalThis.clearTimeout,
		fire() {
			const fns = [...pending.values()];
			pending.clear();
			for (const fn of fns) fn();
		},
		armed: () => pending.size,
		delays: () => delays,
	};
}

describe("decision batch writer", () => {
	it("flushes 15 ms after the first row, one statement per billing account, and only when rows wait", async () => {
		const timers = fakeTimers();
		const statements: string[][] = [];
		const writer = createDecisionBatchWriter({
			flush: async (rows) => {
				statements.push(rows.map((entry) => entry.tenant.billing_account_id));
			},
			logger: silent,
			...timers,
		});
		expect(DECISION_BATCH_DEFAULTS.flushMs).toBe(15);
		expect(timers.armed()).toBe(0);
		const writes = [
			writer.write(row("acct-a", 1)),
			writer.write(row("acct-b", 1)),
			writer.write(row("acct-a", 2)),
		];
		expect(timers.armed()).toBe(1);
		expect(timers.delays()).toEqual([15]);
		expect(statements).toEqual([]);
		timers.fire();
		await Promise.all(writes);
		expect(statements).toEqual([["acct-a", "acct-a"], ["acct-b"]]);
		// Nothing waits: no timer, no statement.
		expect(timers.armed()).toBe(0);
		await writer.flushNow();
		expect(statements).toHaveLength(2);
	});

	it("flushes at once at 50 waiting rows, and a write resolves only after its flush committed", async () => {
		const timers = fakeTimers();
		let commit: () => void = () => {};
		const committed = new Promise<void>((resolve) => {
			commit = resolve;
		});
		const sizes: number[] = [];
		const writer = createDecisionBatchWriter({
			flush: async (rows) => {
				sizes.push(rows.length);
				await committed;
			},
			logger: silent,
			...timers,
		});
		let resolved = 0;
		const writes = Array.from({ length: 50 }, (_, n) =>
			writer.write(row("acct-a", n)).then(() => {
				resolved += 1;
			}),
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(sizes).toEqual([50]);
		expect(resolved).toBe(0);
		commit();
		await Promise.all(writes);
		expect(resolved).toBe(50);
	});

	it("a failed account statement fails only the rows it held; other accounts and later flushes go on", async () => {
		const timers = fakeTimers();
		let failAccount: string | null = "acct-a";
		const writer = createDecisionBatchWriter({
			flush: async (rows) => {
				if (rows[0]?.tenant.billing_account_id === failAccount) {
					throw new Error("statement timeout");
				}
			},
			logger: silent,
			...timers,
		});
		const a = writer.write(row("acct-a", 1));
		const b = writer.write(row("acct-b", 1));
		timers.fire();
		await expect(a).rejects.toThrow("statement timeout");
		await expect(b).resolves.toBeUndefined();
		failAccount = null;
		const later = writer.write(row("acct-a", 2));
		timers.fire();
		await expect(later).resolves.toBeUndefined();
	});

	it("a logger that throws on a failed flush never strands rows or breaks later flushes", async () => {
		const timers = fakeTimers();
		let fail = true;
		const throwing = {
			...silent,
			error: () => {
				throw new Error("logger down");
			},
			child() {
				return throwing;
			},
		};
		const writer = createDecisionBatchWriter({
			flush: async () => {
				if (fail) throw new Error("statement timeout");
			},
			logger: throwing,
			...timers,
		});
		const first = writer.write(row("acct-a", 1));
		timers.fire();
		await expect(first).rejects.toThrow("statement timeout");
		fail = false;
		const later = writer.write(row("acct-a", 2));
		timers.fire();
		await expect(later).resolves.toBeUndefined();
	});

	it("bounds the statement rate: 200 rows from 20 sessions in one burst cost at most 4 statements per account", async () => {
		const timers = fakeTimers();
		let statements = 0;
		const writer = createDecisionBatchWriter({
			flush: async () => {
				statements += 1;
			},
			logger: silent,
			...timers,
		});
		const writes: Promise<void>[] = [];
		for (let n = 0; n < 200; n += 1)
			writes.push(writer.write(row("acct-a", n)));
		timers.fire();
		await Promise.all(writes);
		expect(statements).toBe(4);
	});

	it("rejects with decision_batch_backpressure when queued + in-flight rows reach maxPendingRows, and recovers once flushed", async () => {
		const timers = fakeTimers();
		let release: () => void = () => {};
		const stalled = new Promise<void>((resolve) => {
			release = resolve;
		});
		let flushes = 0;
		const writer = createDecisionBatchWriter({
			flush: async () => {
				flushes += 1;
				if (flushes === 1) await stalled;
			},
			logger: silent,
			maxRows: 2,
			maxPendingRows: 4,
			...timers,
		});
		// 2 rows trigger flush #1 (in-flight = 2), 2 more queue behind it (queued = 2 -> total = 4).
		const w1 = writer.write(row("acct-a", 1));
		const w2 = writer.write(row("acct-a", 2));
		const w3 = writer.write(row("acct-a", 3));
		const w4 = writer.write(row("acct-a", 4));
		expect(writer.waiting()).toBe(4);
		// While flush #1 is stalled, the 5th write is rejected without extending the flush chain.
		await expect(writer.write(row("acct-a", 5))).rejects.toThrow(
			"decision_batch_backpressure",
		);
		expect(writer.waiting()).toBe(4);
		release();
		await Promise.all([w1, w2, w3, w4]);
		expect(writer.waiting()).toBe(0);
		// Capacity is restored after recovery.
		const w6 = writer.write(row("acct-a", 6));
		timers.fire();
		await expect(w6).resolves.toBeUndefined();
		expect(writer.waiting()).toBe(0);
	});

	it("coalesces rows queued during an in-flight flush into one next wave without arming a timer, and chained writes never strand", async () => {
		const timers = fakeTimers();
		let releaseFirst: () => void = () => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const batches: string[][] = [];
		let call = 0;
		const writer = createDecisionBatchWriter({
			flush: async (rows) => {
				call += 1;
				batches.push(
					rows.map((entry) => entry.decision?.fill_id ?? "snapshot-only"),
				);
				if (call === 1) await firstGate;
			},
			logger: silent,
			maxRows: 50,
			...timers,
		});
		const w1 = writer.write(row("acct-a", 1));
		expect(timers.armed()).toBe(1);
		timers.fire();
		expect(batches).toHaveLength(1);
		expect(timers.armed()).toBe(0);

		// While flush #1 is in flight, multiple writes coalesce without arming a timer.
		const w2 = writer.write(row("acct-a", 2));
		const w3 = writer.write(row("acct-a", 3));
		const w4 = writer.write(row("acct-b", 4));
		expect(timers.armed()).toBe(0);
		expect(batches).toHaveLength(1);

		// Chaining a write off w1's resolution must never observe a stale activeFlush and strand.
		let w5!: Promise<void>;
		const chained = w1.then(() => {
			w5 = writer.write(row("acct-a", 5));
			return w5;
		});

		releaseFirst();
		await Promise.all([w1, w2, w3, w4, chained]);
		// w2, w3, w4 (queued during flush #1) and w5 (chained on w1.then before Wave 2 splices)
		// all coalesce into Wave 2: one statement per billing account, zero extra timer.
		expect(batches).toEqual([
			["session-acct-a:decision:1"],
			[
				"session-acct-a:decision:2",
				"session-acct-a:decision:3",
				"session-acct-a:decision:5",
			],
			["session-acct-b:decision:4"],
		]);
		expect(timers.armed()).toBe(0);
		expect(writer.waiting()).toBe(0);
	});

	it("isolates an unexpected non-account failure inside runFlush so activeFlush clears and stop() resolves cleanly", async () => {
		const timers = fakeTimers();
		let poisoned = true;
		let flushCalls = 0;
		const writer = createDecisionBatchWriter({
			flush: async () => {
				flushCalls += 1;
			},
			logger: silent,
			...timers,
		});
		// Force byAccount grouping to throw outside the per-group try/catch by passing a poisoned tenant getter.
		const badRow = row("acct-a", 1);
		const poisonedRow: DecisionBatchRow = {
			...badRow,
			get tenant() {
				if (poisoned) {
					poisoned = false;
					throw new Error("poisoned tenant getter");
				}
				return badRow.tenant;
			},
		};
		void writer.write(poisonedRow);
		timers.fire();
		await writer.stop();
		expect(writer.waiting()).toBe(0);
		expect(flushCalls).toBe(0);

		// A fresh writer handles recovery after a synchronous re-entrant write inside deps.flush.
		let nested!: Promise<void>;
		let reentered = false;
		const reentrantWriter = createDecisionBatchWriter({
			flush: async () => {
				if (!reentered) {
					reentered = true;
					nested = reentrantWriter.write(row("acct-a", 2));
				}
			},
			logger: silent,
			...timers,
		});
		const first = reentrantWriter.write(row("acct-a", 1));
		timers.fire();
		await Promise.all([first, nested]);
		expect(timers.armed()).toBe(0);
		expect(reentrantWriter.waiting()).toBe(0);
	});

	it("stop() rejects subsequent writes immediately, clears any idle timer, and drains queued + in-flight rows", async () => {
		// (a) Idle with an armed timer: stop() clears the timer and flushes the queued row.
		const idleTimers = fakeTimers();
		const idleFlushed: string[] = [];
		const idleWriter = createDecisionBatchWriter({
			flush: async (rows) => {
				for (const entry of rows) {
					if (entry.decision) idleFlushed.push(entry.decision.fill_id);
				}
			},
			logger: silent,
			...idleTimers,
		});
		const idleWrite = idleWriter.write(row("acct-a", 10));
		expect(idleTimers.armed()).toBe(1);
		await idleWriter.stop();
		expect(idleTimers.armed()).toBe(0);
		await idleWrite;
		expect(idleFlushed).toEqual(["session-acct-a:decision:10"]);
		expect(idleWriter.waiting()).toBe(0);

		// (b) In-flight flush with queued rows: no extra timer armed, stop() drains both waves.
		const timers = fakeTimers();
		let release: () => void = () => {};
		const inflight = new Promise<void>((resolve) => {
			release = resolve;
		});
		const flushedIds: string[] = [];
		let call = 0;
		const writer = createDecisionBatchWriter({
			flush: async (rows) => {
				call += 1;
				if (call === 1) await inflight;
				for (const entry of rows) {
					if (entry.decision) flushedIds.push(entry.decision.fill_id);
				}
			},
			logger: silent,
			maxRows: 2,
			...timers,
		});
		const w1 = writer.write(row("acct-a", 1));
		const w2 = writer.write(row("acct-a", 2)); // triggers in-flight flush #1
		const w3 = writer.write(row("acct-a", 3)); // coalesced while flush #1 is in flight
		expect(timers.armed()).toBe(0);

		const stopPromise = writer.stop();
		expect(timers.armed()).toBe(0);
		await expect(writer.write(row("acct-a", 4))).rejects.toThrow(
			"decision_batch_stopped",
		);
		let stoppedDone = false;
		void stopPromise.then(() => {
			stoppedDone = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(stoppedDone).toBe(false);

		release();
		await Promise.all([w1, w2, w3, stopPromise]);
		// Idempotent second stop().
		await writer.stop();
		expect(flushedIds).toEqual([
			"session-acct-a:decision:1",
			"session-acct-a:decision:2",
			"session-acct-a:decision:3",
		]);
		expect(writer.waiting()).toBe(0);
	});
});

const LINEAGE = {
	algorithm_id: "poly.market-maker.two-sided",
	algorithm_version_id: `sha256:${"b".repeat(64)}`,
	config_hash: `sha256:${"c".repeat(64)}`,
	input_snapshot_id: `sha256:${"a".repeat(64)}`,
	assignment_id: "assignment-1",
	correlation_id: "session-1:1",
};

function pendingInput(
	overrides: Partial<QuotePendingInput> = {},
): QuotePendingInput {
	return {
		billing_account_id: "acct-a",
		created_by_user_id: "user-a",
		target_id: "7e0c3c2e-6a43-5f51-9d3a-0b8f3c1d2e4f",
		fill_id: "session-1:1001:0:1",
		observed_at: new Date(0),
		mode: "live",
		intent: {
			provider: "polymarket",
			market_id: "prediction-market:polymarket:0xc0ffee",
			outcome: "Lakers",
			side: "BUY",
			size_usdc: 2.35,
			limit_price: 0.47,
			client_order_id: "0xabc",
			attributes: {
				token_id: "1001",
				placement: "limit",
				...LINEAGE,
			},
		},
		...overrides,
	} as QuotePendingInput;
}

/** Captures inserts; a database stand-in, not a database. */
function insertCapture(fail?: unknown) {
	const values: Array<Record<string, unknown>> = [];
	const db = {
		insert: () => ({
			values: (value: Record<string, unknown>) => ({
				onConflictDoNothing: () => ({
					returning: async () => {
						if (fail) throw fail;
						values.push(value);
						return [{ fillId: value.fillId, execMs: "0.4" }];
					},
				}),
			}),
		}),
	} as unknown as PostgresJsDatabase<Record<string, unknown>>;
	return { db, values };
}

function ledgerOn(hot: PostgresJsDatabase<Record<string, unknown>>) {
	const shared = insertCapture(new Error("service pool must not be used"));
	return createOrderLedger({
		db: shared.db,
		makerReadConcurrency: 1,
		readDb: shared.db,
		hotDb: hot,
		logger: silent as unknown as Logger,
		resolveExecutionMode: async () => {
			throw new Error("no per-write venue read");
		},
	});
}

describe("quote family ledger writes on the trading pool", () => {
	it("writes the pending row on the trading pool with the explicit tenant and mode, no venue read", async () => {
		const hot = insertCapture();
		await ledgerOn(hot.db).insertQuotePending(pendingInput());
		expect(hot.values).toEqual([
			expect.objectContaining({
				billingAccountId: "acct-a",
				createdByUserId: "user-a",
				mode: "live",
				status: "pending",
				algorithmId: "poly.market-maker.two-sided",
			}),
		]);
	});

	it("refuses any other algorithm family", async () => {
		const hot = insertCapture();
		const input = pendingInput();
		await expect(
			ledgerOn(hot.db).insertQuotePending({
				...input,
				intent: {
					...input.intent,
					attributes: {
						...input.intent.attributes,
						algorithm_id: "poly.position-gap",
					},
				},
			}),
		).rejects.toThrow("quote_pending_family_only");
		expect(hot.values).toEqual([]);
	});

	it("the (token, level) backstop still raises AlreadyRestingError", async () => {
		const hot = insertCapture({ cause: { code: "23505" } });
		await expect(
			ledgerOn(hot.db).insertQuotePending(pendingInput()),
		).rejects.toBeInstanceOf(AlreadyRestingError);
	});

	it("a decision batch of mixed tenants is refused before any statement", async () => {
		let statements = 0;
		const hot = {
			execute: async () => {
				statements += 1;
				return [{ written: 2, collisions: 0, exec_ms: 1 }];
			},
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		await expect(
			ledgerOn(hot).writeDecisionBatch([row("acct-a", 1), row("acct-b", 1)]),
		).rejects.toThrow("decision_batch_mixed_tenants");
		expect(statements).toBe(0);
		await ledgerOn(hot).writeDecisionBatch([
			row("acct-a", 1),
			row("acct-a", 2),
		]);
		expect(statements).toBe(1);
	});

	it("refuses a decision row of any other algorithm family", async () => {
		let statements = 0;
		const hot = {
			execute: async () => {
				statements += 1;
				return [{ written: 1, collisions: 0, exec_ms: 1 }];
			},
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const other = row("acct-a", 1);
		await expect(
			ledgerOn(hot).writeDecisionBatch([
				{
					...other,
					decision: other.decision && {
						...other.decision,
						lineage: {
							...(other.decision.lineage as NonNullable<
								NonNullable<DecisionBatchRow["decision"]>["lineage"]
							>),
							algorithm_id: "poly.position-gap",
						},
					},
				},
			]),
		).rejects.toThrow("decision_batch_family_only");
		expect(statements).toBe(0);
	});

	it("a stored snapshot with other content fails the batch (no decision row written)", async () => {
		const hot = {
			execute: async () => [{ written: 0, collisions: 1, exec_ms: 1 }],
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		await expect(
			ledgerOn(hot).writeDecisionBatch([row("acct-a", 1)]),
		).rejects.toThrow("algorithm_input_snapshot_collision");
	});

	it("refuses an in-batch input_snapshot_id collision before issuing any statement, while allowing equivalent key-order duplicates", async () => {
		let statements = 0;
		const hot = {
			execute: async () => {
				statements += 1;
				return [{ written: 2, collisions: 0, exec_ms: 1 }];
			},
		} as unknown as PostgresJsDatabase<Record<string, unknown>>;
		const snap = (
			canonical: Record<string, unknown>,
			quality: Record<string, unknown> = { validation: "validated" },
		) => ({
			input_snapshot_id: LINEAGE.input_snapshot_id,
			algorithm_id: "poly.market-maker.two-sided",
			input_contract_version: "market-maker-facts-v1",
			canonical_input: canonical,
			quality,
		});
		await expect(
			ledgerOn(hot).writeDecisionBatch([
				{ ...row("acct-a", 1), input_snapshot: snap({ a: 1 }) },
				{ ...row("acct-a", 2), input_snapshot: snap({ a: 2 }) },
			]),
		).rejects.toThrow("algorithm_input_snapshot_collision");
		expect(statements).toBe(0);

		// Equivalent JSONB content with reversed key order is accepted in one statement.
		await ledgerOn(hot).writeDecisionBatch([
			{ ...row("acct-a", 1), input_snapshot: snap({ a: 1, b: 2 }) },
			{ ...row("acct-a", 2), input_snapshot: snap({ b: 2, a: 1 }) },
		]);
		expect(statements).toBe(1);
	});
});
