// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Transaction discipline of the market-delta store (story.5031). The service role of the shared
 * tier ships statement_timeout 2 s, lock_timeout 2 s and idle_in_transaction_session_timeout 30 s,
 * and the service pool holds ONE connection. So every store call must:
 *   - run inside one transaction whose FIRST statement sets the writer's own timeouts
 *     (`set_config(.., true)`, i.e. SET LOCAL), and run nothing outside a transaction;
 *   - hold the transaction open only for its own statements (the fake counts open transactions);
 *   - run again, whole, on a fresh connection when the connection died (CONNECTION_CLOSED), and
 *     never on a statement error.
 * The writer's own test (market-delta-writer.test.ts) pins that no store call is open while a
 * Data API or Gamma request runs.
 */
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
	createDrizzleMarketDeltaStore,
	isConnectionError,
	type MarketDeltaDb,
	STORE_CONNECTION_RETRIES,
	transactionGuardSql,
} from "@/features/wallet-analysis/server/market-delta-writer-store";

const dialect = new PgDialect();
const WALLET = `0x${"a".repeat(40)}`;
const COND = `0x${"1".repeat(64)}`;

interface Call {
	tx: number;
	method: string;
	text: string | null;
}

/** Any chained drizzle call returns a thenable that resolves to no rows. */
function chain(): unknown {
	const fn = () => chain();
	return new Proxy(fn, {
		get(_t, prop) {
			if (prop === "then") {
				return (resolve: (v: unknown) => void) => resolve([]);
			}
			return () => chain();
		},
		apply: () => chain(),
	});
}

function render(arg: unknown): string | null {
	try {
		return dialect.sqlToQuery(arg as Parameters<typeof dialect.sqlToQuery>[0])
			.sql;
	} catch {
		return null;
	}
}

function fakeDb(failures: { times: number; code: string } | null = null) {
	const calls: Call[] = [];
	const outside: string[] = [];
	let open = 0;
	let maxOpen = 0;
	let txCount = 0;
	let failed = 0;
	const db = new Proxy(
		{},
		{
			get(_t, prop) {
				if (prop === "transaction") {
					return async (cb: (tx: unknown) => Promise<unknown>) => {
						const id = (txCount += 1);
						open += 1;
						maxOpen = Math.max(maxOpen, open);
						try {
							const tx = new Proxy(
								{},
								{
									get(_x, method) {
										return (...args: unknown[]) => {
											calls.push({
												tx: id,
												method: String(method),
												text: render(args[0]),
											});
											return method === "execute"
												? Promise.resolve([])
												: chain();
										};
									},
								},
							);
							const result = await cb(tx);
							if (failures && failed < failures.times) {
								failed += 1;
								throw Object.assign(new Error("write CONNECTION_CLOSED"), {
									code: failures.code,
								});
							}
							return result;
						} finally {
							open -= 1;
						}
					};
				}
				return () => {
					outside.push(String(prop));
					return chain();
				};
			},
		},
	);
	return {
		db: db as unknown as MarketDeltaDb,
		calls,
		outside,
		stats: () => ({ maxOpen, txCount }),
	};
}

const row = {
	id: "00000000-0000-4000-8000-000000000001",
	walletAddress: WALLET,
	calculatorVersion: 2,
	windowStartMs: 1,
	windowEndMs: 2,
	startedAtMs: 1,
	endedAtMs: 2,
	complete: true,
	reason: null,
	pages: 0,
	requests: 0,
	changedLegs: 0,
	changedRows: 0,
	stuckEvents: 0,
	tombstonedLegs: 0,
	absentLegs: 0,
	droppedLegs: 0,
	resolutionDisagreements: 0,
};

/** Every public store call, with minimal arguments. */
function everyCall(store: ReturnType<typeof createDrizzleMarketDeltaStore>) {
	const retain = {
		nowMs: 1,
		calculatorVersion: 2,
		wallets: [WALLET],
		batch: 10,
		eventClosedBeforeMs: 3,
		eventClosedAfterMs: 1,
		unresolvedLegBeforeMs: 3,
		unresolvedLegAfterMs: 1,
		supersededRowsBeforeMs: 3,
		runsBeforeMs: 3,
	};
	return {
		listPairs: () => store.listPairs(),
		newestRunStartedAtMs: () => store.newestRunStartedAtMs(),
		latestBackfillMarker: () => store.latestBackfillMarker(WALLET),
		latestRuns: () => store.latestRuns([WALLET], 6),
		requestsSince: () => store.requestsSince(1),
		openRun: () => store.openRun(row),
		abandonStaleRuns: () => store.abandonStaleRuns(5),
		loadLegs: () => store.loadLegs(WALLET, "CLOSED", 1, 2),
		loadPendingMarkets: () => store.loadPendingMarkets(WALLET, 1, 10),
		loadStoredLegsForMarkets: () =>
			store.loadStoredLegsForMarkets(WALLET, ["ev-1"]),
		loadResolutions: () => store.loadResolutions([COND]),
		upsertResolutions: () =>
			store.upsertResolutions([
				{
					conditionId: COND,
					eventSlug: "ev-1",
					eventId: "1",
					title: null,
					tokenIds: ["1", "2"],
					outcomes: null,
					payouts: [1, 0],
					closedTimeMs: 1,
					eventClosed: true,
					eventClosedTimeMs: 1,
				},
			]),
		loadOutcomePayouts: () => store.loadOutcomePayouts([COND]),
		loadReferencedMarkets: () => store.loadReferencedMarkets(WALLET, ["ev-1"]),
		loadExistingRows: () => store.loadExistingRows(WALLET, 2, 1),
		loadRebuildMarkets: () => store.loadRebuildMarkets(WALLET, 2, 10),
		writeWallet: () =>
			store.writeWallet({
				run: row,
				runId: row.id,
				walletAddress: WALLET,
				legUpserts: [],
				legTombstones: [],
				legDeletes: [],
				rows: [],
			}),
		writeRunOnly: () => store.writeRunOnly(row),
		retain: () => store.retain(retain),
	};
}

describe("market-delta store transactions", () => {
	it("the guard lifts statement, lock and idle-in-transaction timeouts for the transaction only", () => {
		const text = dialect.sqlToQuery(transactionGuardSql(20_000)).sql;
		expect(text).toContain("set_config('statement_timeout', '20000', true)");
		expect(text).toContain("set_config('lock_timeout', '5000', true)");
		expect(text).toContain(
			"set_config('idle_in_transaction_session_timeout', '60000', true)",
		);
	});

	for (const [name, call] of Object.entries(
		everyCall(createDrizzleMarketDeltaStore({ db: fakeDb().db })),
	)) {
		it(`${name}: first statement sets the timeouts, nothing runs outside a transaction`, async () => {
			const fake = fakeDb();
			const store = createDrizzleMarketDeltaStore({ db: fake.db });
			await everyCall(store)[name as keyof ReturnType<typeof everyCall>]();
			expect(fake.outside).toEqual([]);
			expect(fake.stats().txCount).toBeGreaterThan(0);
			for (let tx = 1; tx <= fake.stats().txCount; tx += 1) {
				const first = fake.calls.find((c) => c.tx === tx);
				expect(first?.method, `tx ${tx} of ${name}`).toBe("execute");
				expect(first?.text).toContain("statement_timeout");
				expect(first?.text).toContain("idle_in_transaction_session_timeout");
			}
			// One transaction at a time: a store call never nests another.
			expect(fake.stats().maxOpen).toBe(1);
			void call;
		});
	}

	it("runs a transaction again on a fresh connection after CONNECTION_CLOSED", async () => {
		const fake = fakeDb({ times: STORE_CONNECTION_RETRIES, code: "CONNECTION_CLOSED" });
		const delays: number[] = [];
		const store = createDrizzleMarketDeltaStore({
			db: fake.db,
			sleep: async (ms) => {
				delays.push(ms);
			},
			retryDelayMs: 100,
		});
		await expect(store.newestRunStartedAtMs()).resolves.toBeNull();
		expect(fake.stats().txCount).toBe(STORE_CONNECTION_RETRIES + 1);
		expect(delays).toEqual([100, 200]);
	});

	it("gives up after the retries and rethrows the connection error", async () => {
		const fake = fakeDb({
			times: STORE_CONNECTION_RETRIES + 1,
			code: "CONNECTION_CLOSED",
		});
		const store = createDrizzleMarketDeltaStore({
			db: fake.db,
			sleep: async () => undefined,
		});
		await expect(store.abandonStaleRuns(1)).rejects.toMatchObject({
			code: "CONNECTION_CLOSED",
		});
		expect(fake.stats().txCount).toBe(STORE_CONNECTION_RETRIES + 1);
	});

	it("never retries a statement error (a timeout or a constraint)", async () => {
		const fake = fakeDb({ times: 5, code: "57014" });
		const store = createDrizzleMarketDeltaStore({
			db: fake.db,
			sleep: async () => undefined,
		});
		await expect(store.abandonStaleRuns(1)).rejects.toMatchObject({
			code: "57014",
		});
		expect(fake.stats().txCount).toBe(1);
	});

	it("classifies connection errors", () => {
		for (const code of [
			"CONNECTION_CLOSED",
			"CONNECTION_ENDED",
			"25P03",
			"57P01",
			"ECONNRESET",
		]) {
			expect(isConnectionError({ code })).toBe(true);
		}
		expect(isConnectionError({ cause: { code: "CONNECTION_CLOSED" } })).toBe(true);
		for (const code of ["57014", "23505", "55P03", "22003"]) {
			expect(isConnectionError({ code })).toBe(false);
		}
		expect(isConnectionError(new Error("x"))).toBe(false);
	});
});
