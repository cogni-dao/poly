// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Hourly market-delta writer (story.5031 S2, task.1791071009) at its seams: a fake Data API,
 * a fake Gamma and an in-memory store that applies writes the way the Postgres store does.
 * Pins: complete vs incomplete walk, hash-skip, stale-leg removal, the stuck-event fallback
 * read through `event_id` + OPEN status, batching of Gamma, the backfill resume marker, and
 * that no store call is open while an HTTP call runs.
 */
import { describe, expect, it } from "vitest";
import {
	type DataApiPositionRow,
	type DataApiPositionsPort,
	type GammaMarketPayload,
	type GammaMarketsPort,
	runMarketDeltaRefreshTick,
} from "@/features/wallet-analysis/server/market-delta-writer";
import {
	type ExistingRowState,
	type LegUpsert,
	legKey,
	type MarketDeltaPair,
	type MarketDeltaStore,
	type RowUpsert,
	type RunRecord,
	type StoredLegWithPayload,
} from "@/features/wallet-analysis/server/market-delta-writer-store";

const NOW = Date.parse("2026-12-05T00:00:00.000Z");
const T = `0x${"a".repeat(40)}`;
const O = `0x${"b".repeat(40)}`;
const PAIR: MarketDeltaPair = {
	billingAccountId: "acct-1",
	ourWallet: O,
	targetWallet: T,
};
const COND = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const TOKEN = (n: number, side: "yes" | "no") =>
	`${n}${side === "yes" ? 1 : 2}`;
const ago = (ms: number) => Math.floor((NOW - ms) / 1000);
const HOUR = 3_600_000;
const DAY = 86_400_000;

function closedRow(
	wallet: string,
	n: number,
	over: Partial<DataApiPositionRow> = {},
): DataApiPositionRow {
	return {
		proxy_wallet: wallet,
		condition_id: COND(n),
		token_id: TOKEN(n, "yes"),
		status: "CLOSED",
		event_slug: `ev-${n}`,
		event_id: `${1000 + n}`,
		last_event_at: ago(2 * DAY),
		avg_price: 0.5,
		total_size: 10,
		current_size: 0,
		total_cost_usdc: 0,
		realized_pnl: 5,
		percent_realized_pnl: 100,
		...over,
	};
}

function redeemableRow(
	wallet: string,
	n: number,
	over: Partial<DataApiPositionRow> = {},
): DataApiPositionRow {
	return {
		proxy_wallet: wallet,
		condition_id: COND(n),
		token_id: TOKEN(n, "yes"),
		status: "REDEEMABLE",
		event_slug: `ev-${n}`,
		event_id: `${1000 + n}`,
		last_event_at: ago(3 * DAY),
		avg_price: 0.5,
		total_size: 10,
		current_size: 10,
		total_cost_usdc: 5,
		realized_pnl: 0,
		percent_realized_pnl: 0,
		...over,
	};
}

function gammaMarket(
	n: number,
	over: {
		closed?: boolean;
		closedAgoMs?: number;
		eventClosed?: boolean;
		prices?: [number, number];
	} = {},
): GammaMarketPayload {
	const closedAt = new Date(NOW - (over.closedAgoMs ?? 2 * DAY));
	const marketTime = closedAt
		.toISOString()
		.replace("T", " ")
		.replace("Z", "")
		.replace(/(\.\d{3})$/, "$1000+00");
	const [yes, no] = over.prices ?? [1, 0];
	return {
		conditionId: COND(n),
		closed: over.closed ?? true,
		closedTime: marketTime,
		clobTokenIds: JSON.stringify([TOKEN(n, "yes"), TOKEN(n, "no")]),
		outcomePrices: JSON.stringify([String(yes), String(no)]),
		resolutionStatus: null,
		events: [
			{
				id: `${1000 + n}`,
				slug: `ev-${n}`,
				closed: over.eventClosed ?? true,
				closedTime: (over.eventClosed ?? true) ? closedAt.toISOString() : null,
			},
		],
	};
}

/** In-memory store that applies a wallet write the way the Postgres store does. */
class FakeStore implements MarketDeltaStore {
	legs = new Map<string, StoredLegWithPayload & { wallet: string }>();
	rows = new Map<string, RowUpsert>();
	runs: RunRecord[] = [];
	pairs: MarketDeltaPair[] = [PAIR];
	active = 0;
	writes = 0;
	/** Wallets whose `writeWallet` throws, the way a 22003 or a 57014 does. */
	failWriteFor = new Set<string>();
	private async call<R>(fn: () => R): Promise<R> {
		this.active += 1;
		try {
			await Promise.resolve();
			return fn();
		} finally {
			this.active -= 1;
		}
	}
	listPairs() {
		return this.call(() => this.pairs);
	}
	newestRunStartedAtMs() {
		return this.call(() =>
			this.runs.length
				? Math.max(...this.runs.map((r) => r.startedAtMs))
				: null,
		);
	}
	latestBackfillMarker(wallet: string) {
		return this.call(() => {
			const mine = this.runs
				.filter(
					(r) =>
						r.walletAddress === wallet &&
						(r.complete || r.reason?.startsWith("backfill_pending:")),
				)
				.sort((a, b) => b.startedAtMs - a.startedAtMs);
			return mine[0]
				? { complete: mine[0].complete, reason: mine[0].reason }
				: null;
		});
	}
	loadStoredLegStates(
		wallet: string,
		status: "CLOSED" | "REDEEMABLE",
		startSec: number,
		endSec: number,
	) {
		return this.call(() =>
			[...this.legs.values()].filter(
				(l) =>
					l.wallet === wallet &&
					l.status === status &&
					l.lastEventAtMs !== null &&
					l.lastEventAtMs >= startSec * 1000 &&
					l.lastEventAtMs <= endSec * 1000,
			),
		);
	}
	loadPendingMarkets(wallet: string, sinceMs: number, limit: number) {
		return this.call(() =>
			[
				...new Set(
					[...this.legs.values()]
						.filter(
							(l) =>
								l.wallet === wallet &&
								(l.lastEventAtMs ?? 0) >= sinceMs &&
								(l.settlePrice === null ||
									l.closedTimeMs === null ||
									(l.eventSlug !== null && l.eventClosed !== true)),
						)
						.map((l) => l.eventSlug ?? l.conditionId),
				),
			].slice(0, limit),
		);
	}
	loadStoredLegsForMarkets(wallet: string, markets: readonly string[]) {
		return this.call(() =>
			[...this.legs.values()].filter(
				(l) =>
					l.wallet === wallet && markets.includes(l.eventSlug ?? l.conditionId),
			),
		);
	}
	loadExistingRows(ourWallet: string): Promise<readonly ExistingRowState[]> {
		return this.call(() =>
			[...this.rows.values()]
				.filter((r) => r.ourWallet === ourWallet)
				.map((r) => ({
					targetWallet: r.targetWallet,
					market: r.market,
					rowHash: r.rowHash,
					finishedAtMs: r.finishedAtMs,
				})),
		);
	}
	writeWallet(write: Parameters<MarketDeltaStore["writeWallet"]>[0]) {
		return this.call(() => {
			if (this.failWriteFor.has(write.walletAddress)) {
				throw new Error("numeric field overflow");
			}
			this.writes += 1;
			const put = (l: LegUpsert) =>
				this.legs.set(legKey(l) + write.walletAddress, {
					...l,
					wallet: write.walletAddress,
				});
			for (const l of write.legUpserts) put(l);
			for (const u of write.legSettleUpdates) {
				const key = legKey(u) + write.walletAddress;
				const prior = this.legs.get(key);
				if (prior) this.legs.set(key, { ...prior, ...u });
			}
			for (const d of write.legDeletes)
				this.legs.delete(legKey(d) + write.walletAddress);
			for (const r of write.rows) {
				this.rows.set(`${r.ourWallet}|${r.targetWallet}|${r.market}`, r);
			}
			this.runs.push(write.run);
		});
	}
	writeRunOnly(run: RunRecord) {
		return this.call(() => {
			this.runs.push(run);
		});
	}
	deleteExpiredLegs() {
		return this.call(() => 0);
	}
}

class FakeDataApi implements DataApiPositionsPort {
	books = new Map<string, DataApiPositionRow[]>();
	/** `${wallet}|${eventId}` -> rows of the OPEN read. */
	openReads = new Map<string, DataApiPositionRow[]>();
	calls: {
		wallet: string;
		status: string;
		eventId?: string | undefined;
		cursor?: string | null | undefined;
	}[] = [];
	pageSize = 1000;
	failWith: Error | null = null;
	rejectedRows = 0;
	constructor(private readonly store: FakeStore) {}
	async listPage(
		wallet: string,
		params: Parameters<DataApiPositionsPort["listPage"]>[1],
	) {
		expect(this.store.active, "a store call is open during HTTP").toBe(0);
		this.calls.push({
			wallet,
			status: params.status,
			eventId: params.eventId,
			cursor: params.cursor,
		});
		if (this.failWith) throw this.failWith;
		let pool: DataApiPositionRow[];
		if (params.status === "OPEN") {
			pool = this.openReads.get(`${wallet}|${params.eventId}`) ?? [];
		} else {
			pool = (this.books.get(wallet) ?? []).filter(
				(r) =>
					r.status === params.status &&
					(r.last_event_at ?? 0) >= (params.start ?? 0) &&
					(r.last_event_at ?? 0) <= (params.end ?? Number.MAX_SAFE_INTEGER),
			);
		}
		const from = params.cursor ? Number(params.cursor) : 0;
		const slice = pool.slice(from, from + this.pageSize);
		const next =
			from + this.pageSize < pool.length ? String(from + this.pageSize) : null;
		return {
			positions: slice,
			rejectedRows: this.rejectedRows,
			nextCursor: next,
		};
	}
}

class FakeGamma implements GammaMarketsPort {
	markets = new Map<string, GammaMarketPayload>();
	calls: string[][] = [];
	fail = false;
	constructor(private readonly store: FakeStore) {}
	async listClosedMarkets(ids: readonly string[]) {
		expect(this.store.active, "a store call is open during HTTP").toBe(0);
		this.calls.push([...ids]);
		if (this.fail) throw new Error("gamma down");
		return ids.flatMap((id) => {
			const m = this.markets.get(id);
			return m ? [m] : [];
		});
	}
}

const logger = () => {
	const lines: Record<string, unknown>[] = [];
	const base = {
		info: (o: Record<string, unknown>) => lines.push(o),
		warn: (o: Record<string, unknown>) => lines.push(o),
		error: (o: Record<string, unknown>) => lines.push(o),
		debug: () => undefined,
		child: () => base,
	};
	return { log: base as never, lines };
};

function setup() {
	const store = new FakeStore();
	const dataApi = new FakeDataApi(store);
	const gamma = new FakeGamma(store);
	const { log, lines } = logger();
	let now = NOW;
	const tick = (limits: Record<string, number> = {}) =>
		runMarketDeltaRefreshTick({
			store,
			dataApi,
			gamma,
			logger: log,
			nowMs: () => now,
			sleep: async () => undefined,
			randomId: (() => {
				let i = 0;
				return () => `00000000-0000-4000-8000-${String(++i).padStart(12, "0")}`;
			})(),
			limits: { backfillDays: 0, ...limits },
		});
	return {
		store,
		dataApi,
		gamma,
		lines,
		tick,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

/** Target and we both hold market 1 (closed 2 days ago); the target also holds market 2 alone. */
function seedBooks(s: ReturnType<typeof setup>) {
	s.dataApi.books.set(T, [
		closedRow(T, 1),
		redeemableRow(T, 2, { realized_pnl: 0 }),
	]);
	s.dataApi.books.set(O, [
		closedRow(O, 1, { realized_pnl: 2, percent_realized_pnl: 40 }),
	]);
	s.gamma.markets.set(COND(1), gammaMarket(1));
	s.gamma.markets.set(COND(2), gammaMarket(2, { prices: [0, 1] }));
}

describe("market-delta writer tick", () => {
	it("writes legs, rows and complete runs for a complete walk, never under an open store call", async () => {
		const s = setup();
		seedBooks(s);
		const result = await s.tick();
		expect(result.skipped).toBeNull();
		expect(result.wallets.map((w) => w.complete)).toEqual([true, true]);
		expect(s.store.runs).toHaveLength(2);
		expect(s.store.legs.size).toBe(3);
		const rows = [...s.store.rows.values()].sort((a, b) =>
			a.market.localeCompare(b.market),
		);
		expect(rows.map((r) => r.market)).toEqual(["ev-1", "ev-2"]);
		// ev-1: target +100% (5 / 5), ours +40% (2 / 5): gap 60.
		expect(rows[0]).toMatchObject({
			entered: true,
			targetReturnPct: 100,
			ourReturnPct: 40,
		});
		expect(rows[0]?.absGapPct).toBeCloseTo(60, 6);
		// ev-2: the target holds a losing REDEEMABLE leg; we never entered.
		expect(rows[1]).toMatchObject({
			entered: false,
			signedGapPct: null,
			absGapPct: null,
		});
		// Settle price and event state were stored on the legs.
		const leg = s.store.legs.get(
			`${legKey({ conditionId: COND(2), tokenId: TOKEN(2, "yes"), status: "REDEEMABLE" })}${T}`,
		);
		expect(leg).toMatchObject({ settlePrice: 0, eventClosed: true });
		// One structured event per wallet run.
		const wallet = s.lines.filter((l) => l.phase === "wallet");
		expect(wallet).toHaveLength(2);
		expect(wallet[0]).toMatchObject({
			event: "poly.market_delta.refresh",
			complete: true,
			pages: 2,
		});
	});

	it("refuses a row that would break a table CHECK and logs it as invalid_rows, not silence", async () => {
		const s = setup();
		seedBooks(s);
		// A negative entry fee makes the saved fees column negative: the row is refused.
		s.dataApi.books.set(T, [
			closedRow(T, 1, { entry_fees_usdc: -1 }),
			redeemableRow(T, 2, { realized_pnl: 0 }),
		]);
		const result = await s.tick();
		const ours = result.wallets.find((w) => w.wallet === O);
		expect(ours?.invalidRows).toBe(1);
		expect([...s.store.rows.values()].map((r) => r.market)).toEqual(["ev-2"]);
		const line = s.lines.find((l) => l.phase === "wallet" && l.wallet === O);
		expect(line).toMatchObject({
			event: "poly.market_delta.refresh",
			invalid_rows: 1,
			changed_rows: 1,
		});
		const target = s.lines.find((l) => l.phase === "wallet" && l.wallet === T);
		expect(target).toMatchObject({ invalid_rows: 0 });
	});

	it("asks Gamma in batches of 40 with every condition once", async () => {
		const s = setup();
		const rows = Array.from({ length: 95 }, (_, i) => closedRow(T, i + 1));
		s.dataApi.books.set(T, rows);
		s.dataApi.books.set(O, []);
		for (let i = 1; i <= 95; i += 1)
			s.gamma.markets.set(COND(i), gammaMarket(i));
		await s.tick();
		expect(s.gamma.calls.map((c) => c.length)).toEqual([40, 40, 15]);
		expect(new Set(s.gamma.calls.flat()).size).toBe(95);
		expect(s.store.rows.size).toBe(95);
	});

	it("skips unchanged legs and rows on the next hour (hash skip)", async () => {
		const s = setup();
		seedBooks(s);
		await s.tick();
		const rowsBefore = [...s.store.rows.values()];
		s.advance(HOUR + 10 * 60_000);
		s.gamma.calls.length = 0;
		const second = await s.tick();
		expect(second.wallets.map((w) => [w.changedLegs, w.changedRows])).toEqual([
			[0, 0],
			[0, 0],
		]);
		// Resolved conditions with a closed event are not asked again.
		expect(s.gamma.calls).toHaveLength(0);
		expect([...s.store.rows.values()]).toEqual(rowsBefore);
	});

	it("does nothing when the previous tick was less than the minimum gap ago", async () => {
		const s = setup();
		seedBooks(s);
		await s.tick();
		s.advance(10 * 60_000);
		const again = await s.tick();
		expect(again.skipped).toBe("ran_recently");
		expect(s.store.runs).toHaveLength(2);
	});

	it("writes no leg and no row for an incomplete walk and says why; the peer keeps its legs", async () => {
		const s = setup();
		seedBooks(s);
		s.dataApi.pageSize = 1;
		// Ours has 1 row: fits. The target has 1 CLOSED + 1 REDEEMABLE: cap at 1 page each is fine,
		// so make the target's CLOSED book 3 rows and cap pages at 2.
		s.dataApi.books.set(T, [
			closedRow(T, 1),
			closedRow(T, 3),
			closedRow(T, 4),
			redeemableRow(T, 2),
		]);
		const result = await s.tick({ hourlyMaxPages: 2 });
		const target = result.wallets.find((w) => w.wallet === T);
		expect(target).toMatchObject({
			complete: false,
			reason: "page_cap",
			changedLegs: 0,
			changedRows: 0,
		});
		expect([...s.store.legs.values()].some((l) => l.wallet === T)).toBe(false);
		expect(s.store.rows.size).toBe(0);
		const ours = result.wallets.find((w) => w.wallet === O);
		// Our walk was complete, but it has no peer: its legs are saved, its run is not complete.
		expect(ours?.complete).toBe(false);
		expect(ours?.reason).toBe("peer_walk_incomplete");
		expect(
			[...s.store.legs.values()].filter((l) => l.wallet === O),
		).toHaveLength(1);
	});

	it("treats a rate limit and a row the client rejected as unknown, not zero", async () => {
		const limited = setup();
		seedBooks(limited);
		const { PolyDataApiRateLimitedError } = await import(
			"@cogni/poly-market-provider/adapters/polymarket"
		);
		limited.dataApi.failWith = new PolyDataApiRateLimitedError(
			"/v2/positions",
			1000,
		);
		const a = await limited.tick();
		expect(
			a.wallets.every((w) => !w.complete && w.reason === "rate_limited"),
		).toBe(true);
		expect(limited.store.legs.size).toBe(0);

		const bad = setup();
		seedBooks(bad);
		bad.dataApi.rejectedRows = 1;
		const b = await bad.tick();
		expect(b.wallets.every((w) => w.reason === "bad_row")).toBe(true);
		expect(bad.store.rows.size).toBe(0);
	});

	it("writes no row when Gamma fails and the run says gamma_unavailable", async () => {
		const s = setup();
		seedBooks(s);
		s.gamma.fail = true;
		const result = await s.tick();
		expect(
			result.wallets.every(
				(w) => !w.complete && w.reason === "gamma_unavailable",
			),
		).toBe(true);
		expect(s.store.rows.size).toBe(0);
	});

	it("deletes a REDEEMABLE leg a complete walk no longer returns, and the leg a redeem replaced", async () => {
		const s = setup();
		seedBooks(s);
		await s.tick();
		// Hour 2: the target redeemed market 2 (it is now a CLOSED row) and dropped nothing else.
		s.dataApi.books.set(T, [
			closedRow(T, 1),
			closedRow(T, 2, {
				last_event_at: ago(10 * 60_000),
				realized_pnl: -5,
				percent_realized_pnl: -100,
			}),
		]);
		s.advance(HOUR + 10 * 60_000);
		await s.tick();
		const targetLegs = [...s.store.legs.values()].filter((l) => l.wallet === T);
		expect(
			targetLegs
				.map((l) => `${l.conditionId === COND(2) ? 2 : 1}:${l.status}`)
				.sort(),
		).toEqual(["1:CLOSED", "2:CLOSED"]);
	});

	it("keeps a stored leg that fell out of the walk window, so the market is not recomputed without it", async () => {
		const s = setup();
		// The target sold one token of market 1 eight days ago (CLOSED) and holds the other token
		// as a REDEEMABLE leg traded three days ago.
		s.dataApi.books.set(T, [
			closedRow(T, 1, { last_event_at: ago(8 * DAY) }),
			redeemableRow(T, 1, {
				token_id: TOKEN(1, "no"),
				last_event_at: ago(3 * DAY),
			}),
		]);
		s.dataApi.books.set(O, []);
		s.gamma.markets.set(COND(1), gammaMarket(1));
		await s.tick();
		expect([...s.store.rows.values()][0]?.targetLegs).toBe(2);
		// Ten days later the CLOSED leg is older than the 9-day window and no longer walked.
		s.advance(10 * DAY);
		const second = await s.tick();
		expect(s.dataApi.books.get(T)).toHaveLength(2);
		expect([...s.store.rows.values()][0]?.targetLegs).toBe(2);
		expect(second.wallets.find((w) => w.wallet === T)?.changedRows).toBe(0);
		expect(
			[...s.store.legs.values()].filter((l) => l.wallet === T),
		).toHaveLength(2);
	});

	describe("stuck event fallback", () => {
		function stuckSetup() {
			const s = setup();
			// The event stays open although the touched market closed 26 hours ago.
			s.dataApi.books.set(T, [
				redeemableRow(T, 1, { last_event_at: ago(2 * DAY) }),
			]);
			s.dataApi.books.set(O, []);
			s.gamma.markets.set(
				COND(1),
				gammaMarket(1, { closedAgoMs: 26 * HOUR, eventClosed: false }),
			);
			return s;
		}

		it("finishes the market through the event-scoped OPEN read when no row is OPEN", async () => {
			const s = stuckSetup();
			// The OPEN read also returns REDEEMABLE rows; they are not open legs.
			s.dataApi.openReads.set(`${T}|1001`, [redeemableRow(T, 1)]);
			const result = await s.tick();
			const openCall = s.dataApi.calls.find((c) => c.status === "OPEN");
			expect(openCall).toMatchObject({ wallet: T, eventId: "1001" });
			expect([...s.store.rows.values()].map((r) => r.market)).toEqual(["ev-1"]);
			expect(result.wallets.find((w) => w.wallet === O)?.stuckEvents).toBe(1);
			// finished_at is the last condition close plus the 24 hours of the fallback.
			expect([...s.store.rows.values()][0]?.finishedAtMs).toBe(
				NOW - 26 * HOUR + 24 * HOUR,
			);
		});

		it("keeps the market unfinished when a row of that event is OPEN", async () => {
			const s = stuckSetup();
			s.dataApi.openReads.set(`${T}|1001`, [
				redeemableRow(T, 1),
				{ ...redeemableRow(T, 9), status: "OPEN", event_id: "1001" },
			]);
			await s.tick();
			expect(s.store.rows.size).toBe(0);
		});

		it("treats a failed OPEN read as open", async () => {
			const s = stuckSetup();
			const original = s.dataApi.listPage.bind(s.dataApi);
			s.dataApi.listPage = async (wallet, params) => {
				if (params.status === "OPEN") throw new Error("boom");
				return original(wallet, params);
			};
			await s.tick();
			expect(s.store.rows.size).toBe(0);
		});

		it("does no OPEN read for an event that is not old enough", async () => {
			const s = setup();
			s.dataApi.books.set(T, [redeemableRow(T, 1)]);
			s.dataApi.books.set(O, []);
			s.gamma.markets.set(
				COND(1),
				gammaMarket(1, { closedAgoMs: 3 * HOUR, eventClosed: false }),
			);
			await s.tick();
			expect(s.dataApi.calls.some((c) => c.status === "OPEN")).toBe(false);
			expect(s.store.rows.size).toBe(0);
		});
	});

	it("holds a market in the one-hour grace and finishes it on the next hour without a new walk row", async () => {
		const s = setup();
		s.dataApi.books.set(T, [
			redeemableRow(T, 1, { last_event_at: ago(30 * 60_000) }),
		]);
		s.dataApi.books.set(O, []);
		s.gamma.markets.set(COND(1), gammaMarket(1, { closedAgoMs: 20 * 60_000 }));
		await s.tick();
		expect(s.store.rows.size).toBe(0);
		s.advance(HOUR + 5 * 60_000);
		await s.tick();
		expect(s.store.rows.size).toBe(1);
	});

	it("resumes the one-time CLOSED backfill from the pending run row, 3-day slices, until 30 days", async () => {
		const s = setup();
		s.dataApi.books.set(O, []);
		// Target legs in three slices: 4 d ago, 14 d ago, 25 d ago (all CLOSED, market closed).
		const rows = [4, 14, 25].map((d, i) =>
			closedRow(T, i + 1, { last_event_at: ago(d * DAY) }),
		);
		s.dataApi.books.set(T, rows);
		for (let i = 1; i <= 3; i += 1)
			s.gamma.markets.set(COND(i), gammaMarket(i));
		// A budget of one backfill leg per tick: each tick walks slices only until a slice has returned a leg.
		const lim = { backfillDays: 30, backfillLegBudget: 1 };
		await s.tick(lim);
		let markers = s.store.runs
			.filter((r) => r.walletAddress === T)
			.map((r) => r.reason);
		expect(markers.at(-1)).toMatch(/^backfill_pending:\d+$/);
		const firstCursor = Number(markers.at(-1)?.split(":")[1]);
		s.advance(HOUR + 10 * 60_000);
		await s.tick(lim);
		markers = s.store.runs
			.filter((r) => r.walletAddress === T)
			.map((r) => r.reason);
		const secondCursor = Number(markers.at(-1)?.split(":")[1]);
		expect(secondCursor).toBeLessThan(firstCursor);
		for (
			let i = 0;
			i < 12 &&
			s.store.runs.filter((r) => r.walletAddress === T).at(-1)?.complete !==
				true;
			i += 1
		) {
			s.advance(HOUR + 10 * 60_000);
			await s.tick(lim);
		}
		expect(
			s.store.runs.filter((r) => r.walletAddress === T).at(-1),
		).toMatchObject({
			complete: true,
			reason: null,
		});
		expect(s.store.rows.size).toBe(3);
	});

	it("counts only backfill-slice legs against the budget, so a large hourly book cannot starve the backfill", async () => {
		const s = setup();
		s.dataApi.books.set(O, []);
		// Hourly legs (CLOSED 2-4 d, REDEEMABLE 5 d) number 4, above the budget of 1; backfill legs sit at 14 d and 25 d.
		s.dataApi.books.set(T, [
			closedRow(T, 1, { last_event_at: ago(2 * DAY) }),
			closedRow(T, 2, { last_event_at: ago(3 * DAY) }),
			closedRow(T, 3, { last_event_at: ago(4 * DAY) }),
			redeemableRow(T, 4, { last_event_at: ago(5 * DAY) }),
			closedRow(T, 5, { last_event_at: ago(14 * DAY) }),
			closedRow(T, 6, { last_event_at: ago(25 * DAY) }),
		]);
		for (let i = 1; i <= 6; i += 1)
			s.gamma.markets.set(COND(i), gammaMarket(i));
		const lim = { backfillDays: 30, backfillLegBudget: 1 };
		const cursors: number[] = [];
		for (let i = 0; i < 12; i += 1) {
			await s.tick(lim);
			const last = s.store.runs.filter((r) => r.walletAddress === T).at(-1);
			if (last?.complete) break;
			cursors.push(Number(last?.reason?.split(":")[1]));
			s.advance(HOUR + 10 * 60_000);
		}
		// The cursor advanced on the very first tick although the hourly legs (4) exceed the budget (1).
		expect(cursors.length).toBeGreaterThan(0);
		expect(cursors[0]).toBeLessThan(Math.floor(NOW / 1000));
		expect(new Set(cursors).size).toBe(cursors.length);
		expect(
			s.store.runs.filter((r) => r.walletAddress === T).at(-1),
		).toMatchObject({ complete: true, reason: null });
		expect(s.store.rows.size).toBe(6);
	});

	it("bounds money at numeric(20,8): an oversize value is an invalid row, not a thrown write", async () => {
		const s = setup();
		seedBooks(s);
		// 5e12 of realized P&L at 100% gives a 5e12 cost: above 1e12, so the row is refused.
		s.dataApi.books.set(T, [
			closedRow(T, 1, { realized_pnl: 5e12, percent_realized_pnl: 100 }),
			redeemableRow(T, 2, { realized_pnl: 0 }),
		]);
		const result = await s.tick();
		expect(result.wallets.find((w) => w.wallet === O)?.invalidRows).toBe(1);
		expect([...s.store.rows.values()].map((r) => r.market)).toEqual(["ev-2"]);
		expect(result.wallets.every((w) => w.complete)).toBe(true);
	});

	it("records write_failed for a wallet whose write throws and still writes the next wallet", async () => {
		const s = setup();
		seedBooks(s);
		s.store.failWriteFor.add(T);
		const result = await s.tick();
		const failed = s.store.runs.find((r) => r.walletAddress === T);
		expect(failed).toMatchObject({
			complete: false,
			reason: "write_failed",
			changedLegs: 0,
			changedRows: 0,
		});
		const other = s.store.runs.find((r) => r.walletAddress === O);
		expect(other).toBeDefined();
		expect(result.wallets).toHaveLength(2);
		expect(result.wallets.find((w) => w.wallet === T)).toMatchObject({
			complete: false,
			reason: "write_failed",
		});
		expect(s.lines.some((l) => l.phase === "write_failed")).toBe(true);
		expect(s.lines.find((l) => l.phase === "tick")).toMatchObject({
			wallets: 2,
		});
	});
});
