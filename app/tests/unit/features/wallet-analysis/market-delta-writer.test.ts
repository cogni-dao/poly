// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Hourly market-delta writer (story.5031 S2, task.1791071009) at its seams: a fake Data API,
 * a fake Gamma and an in-memory store that applies writes the way the Postgres store does.
 * Pins: complete vs incomplete walk, hash-skip, the absence tombstone (3 complete absences
 * before a drop, the leg keeps counting), the stuck-event fallback read through `event_id` +
 * OPEN status, batching of Gamma newest first, the one per-condition resolution store, the
 * run row written BEFORE the walk and closed after it (also when a tick throws), a bounded
 * first run over a large book, the calculator-version rebuild, the backfill resume marker, and
 * that no store call is open while an HTTP call runs.
 */
import { describe, expect, it } from "vitest";
import { nextTickDelayMs } from "@/bootstrap/jobs/market-delta-refresh.job";
import {
	type DataApiPositionRow,
	type DataApiPositionsPort,
	type GammaMarketPayload,
	type GammaMarketsPort,
	runMarketDeltaRefreshTick,
} from "@/features/wallet-analysis/server/market-delta-writer";
import {
	type ExistingRowState,
	legKey,
	type MarketDeltaPair,
	type MarketDeltaStore,
	type OutcomePayout,
	type RetentionParams,
	type RowUpsert,
	type RunRecord,
	type StoredLeg,
	type StoredResolution,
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
	legs = new Map<string, StoredLeg & { wallet: string }>();
	resolutions = new Map<string, StoredResolution>();
	/** Keyed `our|target|market|version`. */
	rows = new Map<string, RowUpsert>();
	/** One entry per run id: `openRun` adds it, the close replaces it. */
	runs: RunRecord[] = [];
	pairs: MarketDeltaPair[] = [PAIR];
	active = 0;
	writes = 0;
	resolutionWrites = 0;
	retainCalls: RetentionParams[] = [];
	/** Wallets whose `writeWallet` throws, the way a 22003 or a 57014 does. */
	failWriteFor = new Set<string>();
	/** What `poly_market_outcomes` holds, for the disagreement log. */
	outcomes: OutcomePayout[] = [];
	/** Makes `loadResolutions` throw, the way a store outage mid-tick does. */
	failLoadResolutions = false;
	private async call<R>(fn: () => R): Promise<R> {
		this.active += 1;
		try {
			await Promise.resolve();
			return fn();
		} finally {
			this.active -= 1;
		}
	}
	private putRun(run: RunRecord) {
		const i = this.runs.findIndex((r) => r.id === run.id);
		if (i >= 0) this.runs[i] = run;
		else this.runs.push(run);
	}
	rowKey(r: RowUpsert) {
		return `${r.ourWallet}|${r.targetWallet}|${r.market}|${r.calculatorVersion}`;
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
						(r.complete || r.reason?.startsWith("backfill_")),
				)
				.sort((a, b) => b.startedAtMs - a.startedAtMs);
			return mine[0]
				? { complete: mine[0].complete, reason: mine[0].reason }
				: null;
		});
	}
	latestRuns(wallets: readonly string[], perWallet: number) {
		return this.call(() =>
			wallets.flatMap((w) =>
				this.runs
					.filter((r) => r.walletAddress === w)
					.sort((x, y) => y.startedAtMs - x.startedAtMs)
					.slice(0, perWallet)
					.map((r) => ({
						walletAddress: w,
						complete: r.complete,
						reason: r.reason,
					})),
			),
		);
	}
	requestsSince(sinceMs: number) {
		return this.call(() =>
			this.runs
				.filter((r) => r.startedAtMs >= sinceMs)
				.reduce((n, r) => n + r.requests, 0),
		);
	}
	abandonStaleRuns(beforeMs: number) {
		return this.call(() => {
			let n = 0;
			this.runs = this.runs.map((r) => {
				if (r.endedAtMs === null && r.startedAtMs < beforeMs) {
					n += 1;
					return { ...r, reason: "abandoned", endedAtMs: beforeMs };
				}
				return r;
			});
			return n;
		});
	}
	loadOutcomePayouts(ids: readonly string[]) {
		return this.call(() => this.outcomes.filter((o) => ids.includes(o.conditionId)));
	}
	loadReferencedMarkets(wallet: string, markets: readonly string[]) {
		return this.call(
			() =>
				new Set(
					[...this.rows.values()]
						.filter(
							(r) =>
								markets.includes(r.market) &&
								(r.ourWallet === wallet || r.targetWallet === wallet),
						)
						.map((r) => r.market),
				),
		);
	}
	openRun(run: RunRecord) {
		return this.call(() => this.putRun(run));
	}
	loadLegs(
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
						.filter((l) => {
							if (l.wallet !== wallet || (l.lastEventAtMs ?? 0) < sinceMs)
								return false;
							const r = this.resolutions.get(l.conditionId);
							return (
								!r || (l.eventSlug !== null && r.eventClosed !== true)
							);
						})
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
	loadResolutions(ids: readonly string[]) {
		return this.call(() => {
			if (this.failLoadResolutions) throw new Error("store down");
			return ids.flatMap((id) => {
				const r = this.resolutions.get(id);
				return r ? [r] : [];
			});
		});
	}
	upsertResolutions(rows: readonly StoredResolution[]) {
		return this.call(() => {
			this.resolutionWrites += rows.length;
			for (const r of rows) this.resolutions.set(r.conditionId, r);
		});
	}
	loadExistingRows(ourWallet: string): Promise<readonly ExistingRowState[]> {
		return this.call(() =>
			[...this.rows.values()]
				.filter(
					(r) => r.ourWallet === ourWallet && r.calculatorVersion === 2,
				)
				.map((r) => ({
					targetWallet: r.targetWallet,
					market: r.market,
					rowHash: r.rowHash,
					finishedAtMs: r.finishedAtMs,
				})),
		);
	}
	loadRebuildMarkets(ourWallet: string, version: number, limit: number) {
		return this.call(() => {
			const all = [...this.rows.values()];
			return [
				...new Set(
					all
						.filter(
							(r) =>
								r.ourWallet === ourWallet &&
								r.calculatorVersion < version &&
								!all.some(
									(n) =>
										n.ourWallet === r.ourWallet &&
										n.targetWallet === r.targetWallet &&
										n.market === r.market &&
										n.calculatorVersion === version,
								),
						)
						.map((r) => r.market),
				),
			].slice(0, limit);
		});
	}
	writeWallet(write: Parameters<MarketDeltaStore["writeWallet"]>[0]) {
		return this.call(() => {
			if (this.failWriteFor.has(write.walletAddress)) {
				throw new Error("numeric field overflow");
			}
			this.writes += 1;
			for (const l of write.legUpserts) {
				this.legs.set(legKey(l) + write.walletAddress, {
					...l,
					wallet: write.walletAddress,
					absentSinceMs: null,
					absentRuns: 0,
				});
			}
			for (const t of write.legTombstones) {
				const key = legKey(t) + write.walletAddress;
				const prior = this.legs.get(key);
				if (prior) {
					this.legs.set(key, {
						...prior,
						absentRuns: t.absentRuns,
						absentSinceMs: t.absentSinceMs,
					});
				}
			}
			for (const d of write.legDeletes)
				this.legs.delete(legKey(d) + write.walletAddress);
			for (const r of write.rows) this.rows.set(this.rowKey(r), r);
			this.putRun(write.run);
		});
	}
	writeRunOnly(run: RunRecord) {
		return this.call(() => this.putRun(run));
	}
	retain(params: RetentionParams) {
		return this.call(() => {
			this.retainCalls.push(params);
			return {
				abandonedRuns: 0,
				supersededRows: 0,
				unreferencedLegs: 0,
				orphanResolutions: 0,
				unresolvedLegs: 0,
				expiredRuns: 0,
			};
		});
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
	let idCounter = 0;
	const sleeps: number[] = [];
	const tick = (limits: Record<string, number> = {}) =>
		runMarketDeltaRefreshTick({
			store,
			dataApi,
			gamma,
			logger: log,
			nowMs: () => now,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
			random: () => 0,
			randomId: () => `00000000-0000-4000-8000-${String(++idCounter).padStart(12, "0")}`,
			limits: { backfillDays: 0, ...limits },
		});
	return {
		store,
		dataApi,
		gamma,
		sleeps,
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
		// The settle price and the event state live once per condition, never on a leg.
		expect(s.store.resolutions.get(COND(2))).toMatchObject({
			tokenIds: [TOKEN(2, "yes"), TOKEN(2, "no")],
			payouts: [0, 1],
			eventClosed: true,
		});
		expect(s.store.resolutions.size).toBe(2);
		const leg = s.store.legs.get(
			`${legKey({ conditionId: COND(2), tokenId: TOKEN(2, "yes"), status: "REDEEMABLE" })}${T}`,
		);
		expect(leg).toMatchObject({ totalCostUsdc: 5, absentRuns: 0 });
		expect(leg).not.toHaveProperty("payload");
		expect(leg).not.toHaveProperty("settlePrice");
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
		expect(s.store.retainCalls).toHaveLength(1);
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
		expect(ours?.reason).toBe("backfill_done:peer_walk_incomplete");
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
				(w) =>
					!w.complete && w.reason === "backfill_done:gamma_unavailable",
			),
		).toBe(true);
		expect(s.store.rows.size).toBe(0);
		// The walk was complete, so its legs are saved and the next hour asks Gamma again.
		expect(s.store.legs.size).toBe(3);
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
			s.store.runs.filter((r) => r.walletAddress === T).at(-1)?.reason !==
				null;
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
			if (last?.reason === null) break;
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

	describe("run rows, first run and tombstones", () => {
		it("writes the run row (complete=false, running) before the first request and closes the same row", async () => {
			const s = setup();
			seedBooks(s);
			let atFirstRequest: RunRecord[] = [];
			const listPage = s.dataApi.listPage.bind(s.dataApi);
			let first = true;
			s.dataApi.listPage = async (wallet, params) => {
				if (first) {
					first = false;
					atFirstRequest = s.store.runs.map((r) => ({ ...r }));
				}
				return listPage(wallet, params);
			};
			await s.tick();
			// Every wallet's run row exists before the first request, all with the tick's start.
			expect(atFirstRequest).toHaveLength(2);
			expect(
				atFirstRequest.every(
					(r) =>
						!r.complete &&
						r.reason === "running" &&
						r.endedAtMs === null &&
						r.startedAtMs === NOW,
				),
			).toBe(true);
			// One row per wallet walk, closed in place (never a second row).
			expect(s.store.runs).toHaveLength(2);
			expect(s.store.runs.every((r) => r.endedAtMs !== null)).toBe(true);
			expect(s.store.runs.map((r) => r.id)).toContain(atFirstRequest[0]?.id);
		});

		it("closes every open run as tick_error when the tick throws, so the failure shows without logs", async () => {
			const s = setup();
			seedBooks(s);
			s.store.failLoadResolutions = true;
			await expect(s.tick()).rejects.toThrow("store down");
			expect(s.store.runs).toHaveLength(2);
			expect(
				s.store.runs.every(
					(r) =>
						!r.complete && r.reason === "tick_error" && r.endedAtMs !== null,
				),
			).toBe(true);
			expect(s.lines.some((l) => l.phase === "tick_error")).toBe(true);
		});

		it("bounds a first run over a large book: newest first, partial rows, a recorded run, and a complete run after a few hours", async () => {
			const s = setup();
			const N = 1_200;
			// end_date climbs with n, so the newest windows are the highest n.
			const endDate = (n: number) =>
				new Date(NOW - (N - n) * 60_000).toISOString();
			s.dataApi.books.set(
				T,
				Array.from({ length: N }, (_, i) =>
					closedRow(T, i + 1, { end_date: endDate(i + 1) }),
				),
			);
			s.dataApi.books.set(O, []);
			for (let i = 1; i <= N; i += 1)
				s.gamma.markets.set(COND(i), gammaMarket(i));
			// 10 Gamma calls of 40 = 400 conditions per tick.
			const lim = { gammaMaxCalls: 10 };
			const first = await s.tick(lim);
			expect(first.gammaCalls).toBe(10);
			expect(first.gammaRemaining).toBe(800);
			// Every wallet has a recorded run row that says why it is not complete.
			expect(s.store.runs).toHaveLength(2);
			expect(
				s.store.runs.every(
					(r) => !r.complete && r.reason === "backfill_done:gamma_partial:800",
				),
			).toBe(true);
			// The newest 400 conditions resolved, were saved and have rows; the older tail has none.
			expect(s.store.resolutions.size).toBe(400);
			expect(s.store.rows.size).toBe(400);
			expect(s.store.resolutions.has(COND(N))).toBe(true);
			expect(s.store.resolutions.has(COND(1))).toBe(false);
			// Progress persists: each next hour asks only for the remainder.
			s.advance(HOUR + 10 * 60_000);
			s.gamma.calls.length = 0;
			await s.tick(lim);
			expect(s.gamma.calls.flat().includes(COND(N))).toBe(false);
			expect(s.store.rows.size).toBe(800);
			s.advance(HOUR + 10 * 60_000);
			const third = await s.tick(lim);
			expect(third.gammaRemaining).toBe(0);
			expect(s.store.rows.size).toBe(1_200);
			expect(
				s.store.runs
					.filter((r) => r.walletAddress === T)
					.at(-1),
			).toMatchObject({ complete: true, reason: null });
		});

		it("flushes what Gamma returned every 20 calls, so a cut-off tick keeps its progress", async () => {
			const s = setup();
			const N = 400;
			s.dataApi.books.set(
				T,
				Array.from({ length: N }, (_, i) => closedRow(T, i + 1)),
			);
			s.dataApi.books.set(O, []);
			for (let i = 1; i <= N; i += 1)
				s.gamma.markets.set(COND(i), gammaMarket(i));
			const writes: number[] = [];
			const upsert = s.store.upsertResolutions.bind(s.store);
			s.store.upsertResolutions = async (rows) => {
				writes.push(rows.length);
				return upsert(rows);
			};
			// 400 conditions = 10 calls: one flush at the end only.
			await s.tick();
			expect(writes).toEqual([400]);
			const t = setup();
			t.dataApi.books.set(
				T,
				Array.from({ length: 1_000 }, (_, i) => closedRow(T, i + 1)),
			);
			t.dataApi.books.set(O, []);
			for (let i = 1; i <= 1_000; i += 1)
				t.gamma.markets.set(COND(i), gammaMarket(i));
			const writes2: number[] = [];
			const upsert2 = t.store.upsertResolutions.bind(t.store);
			t.store.upsertResolutions = async (rows) => {
				writes2.push(rows.length);
				return upsert2(rows);
			};
			// 1,000 conditions = 25 calls: a flush at call 20 (800 resolutions), the rest at the end.
			await t.tick();
			expect(writes2).toEqual([800, 200]);
		});

		describe("absence tombstone", () => {
			function tombstoneSetup() {
				const s = setup();
				seedBooks(s);
				return s;
			}
			const targetLeg2 = (s: ReturnType<typeof setup>) =>
				s.store.legs.get(
					`${legKey({ conditionId: COND(2), tokenId: TOKEN(2, "yes"), status: "REDEEMABLE" })}${T}`,
				);

			it("keeps a leg that a finished row names through any number of runs, and drops it only after 24 hours of absence", async () => {
				const s = tombstoneSetup();
				await s.tick();
				const full = s.dataApi.books.get(T) ?? [];
				const rowBefore = [...s.store.rows.values()].find(
					(r) => r.market === "ev-2",
				);
				expect(rowBefore?.targetLegs).toBe(1);
				// The vendor stops returning market 2's REDEEMABLE leg (a glitch that looks complete).
				s.dataApi.books.set(
					T,
					full.filter((r) => r.condition_id !== COND(2)),
				);
				const counts: Record<string, unknown>[] = [];
				// Four complete absences in about 4 hours: past the 3-run mark, short of 24 hours.
				for (const absentRuns of [1, 2, 3, 4]) {
					s.advance(HOUR + 10 * 60_000);
					const result = await s.tick();
					expect(targetLeg2(s)).toMatchObject({ absentRuns });
					expect(targetLeg2(s)?.absentSinceMs).not.toBeNull();
					// The finished market still counts the leg: its row did not change.
					expect(
						[...s.store.rows.values()].find((r) => r.market === "ev-2"),
					).toEqual(rowBefore);
					counts.push(
						result.wallets.find((w) => w.wallet === T) as unknown as Record<
							string,
							unknown
						>,
					);
				}
				expect(counts[0]).toMatchObject({
					tombstonedLegs: 1,
					absentLegs: 1,
					droppedLegs: 0,
				});
				expect(counts[3]).toMatchObject({
					tombstonedLegs: 0,
					absentLegs: 1,
					droppedLegs: 0,
				});
				// 25 hours after the first absence the leg is dropped, and the run says so.
				s.advance(25 * HOUR);
				const last = await s.tick();
				expect(targetLeg2(s)).toBeUndefined();
				expect(last.wallets.find((w) => w.wallet === T)).toMatchObject({
					droppedLegs: 1,
					absentLegs: 0,
				});
				expect(
					s.store.runs.some((r) => r.walletAddress === T && r.droppedLegs === 1),
				).toBe(true);
				expect(
					s.lines.some(
						(l) =>
							l.phase === "wallet" && l.wallet === T && l.dropped_legs === 1,
					),
				).toBe(true);
			});

			it("drops a leg that no row names on the third complete absence", async () => {
				const s = tombstoneSetup();
				// Only we hold market 3: the target has no leg, so no row ever names it.
				s.dataApi.books.set(O, [
					...(s.dataApi.books.get(O) ?? []),
					redeemableRow(O, 3),
				]);
				s.gamma.markets.set(COND(3), gammaMarket(3));
				await s.tick();
				const ourLeg3 = () =>
					s.store.legs.get(
						`${legKey({ conditionId: COND(3), tokenId: TOKEN(3, "yes"), status: "REDEEMABLE" })}${O}`,
					);
				expect(ourLeg3()).toBeDefined();
				expect([...s.store.rows.values()].some((r) => r.market === "ev-3")).toBe(
					false,
				);
				s.dataApi.books.set(
					O,
					(s.dataApi.books.get(O) ?? []).filter(
						(r) => r.condition_id !== COND(3),
					),
				);
				for (const absentRuns of [1, 2]) {
					s.advance(HOUR + 10 * 60_000);
					await s.tick();
					expect(ourLeg3()).toMatchObject({ absentRuns });
				}
				s.advance(HOUR + 10 * 60_000);
				const third = await s.tick();
				expect(ourLeg3()).toBeUndefined();
				expect(third.wallets.find((w) => w.wallet === O)).toMatchObject({
					droppedLegs: 1,
				});
			});

			it("clears the tombstone when the leg comes back, and writes nothing else", async () => {
				const s = tombstoneSetup();
				await s.tick();
				const full = s.dataApi.books.get(T) ?? [];
				s.dataApi.books.set(
					T,
					full.filter((r) => r.condition_id !== COND(2)),
				);
				s.advance(HOUR + 10 * 60_000);
				await s.tick();
				expect(targetLeg2(s)).toMatchObject({ absentRuns: 1 });
				s.dataApi.books.set(T, full);
				s.advance(HOUR + 10 * 60_000);
				const back = await s.tick();
				expect(targetLeg2(s)).toMatchObject({
					absentRuns: 0,
					absentSinceMs: null,
				});
				expect(back.wallets.find((w) => w.wallet === T)).toMatchObject({
					changedLegs: 1,
					changedRows: 0,
					absentLegs: 0,
				});
			});

			it("does not count an absence for a leg outside the walked window", async () => {
				const s = tombstoneSetup();
				await s.tick();
				// 31 days later the REDEEMABLE window no longer reaches the leg (last traded 3 days
				// before the first tick); the vendor book is unchanged.
				s.advance(31 * DAY);
				await s.tick();
				expect(targetLeg2(s)).toMatchObject({ absentRuns: 0 });
			});
		});

		it("rebuilds markets that hold only an older calculator version from the retained legs and resolutions, with no HTTP", async () => {
			const s = setup();
			s.dataApi.books.set(T, []);
			s.dataApi.books.set(O, []);
			// A finished market of 40 days ago: its legs left every walk window, its row is version 1.
			const legAt = ago(40 * DAY) * 1000;
			s.store.legs.set(
				`${legKey({ conditionId: COND(7), tokenId: TOKEN(7, "yes"), status: "CLOSED" })}${T}`,
				{
					wallet: T,
					conditionId: COND(7),
					tokenId: TOKEN(7, "yes"),
					status: "CLOSED",
					eventSlug: "ev-7",
					lastEventAtMs: legAt,
					avgPrice: 0.5,
					totalSize: 10,
					currentSize: 0,
					totalCostUsdc: 0,
					entryFeesUsdc: null,
					realizedPnl: 5,
					percentRealizedPnl: 100,
					payloadHash: "h",
					absentSinceMs: null,
					absentRuns: 0,
				},
			);
			s.store.resolutions.set(COND(7), {
				conditionId: COND(7),
				eventSlug: "ev-7",
				eventId: "1007",
				title: "m7",
				tokenIds: [TOKEN(7, "yes"), TOKEN(7, "no")],
				outcomes: null,
				payouts: [1, 0],
				closedTimeMs: NOW - 39 * DAY,
				eventClosed: true,
				eventClosedTimeMs: NOW - 39 * DAY,
			});
			const old: RowUpsert = {
				ourWallet: O,
				targetWallet: T,
				market: "ev-7",
				calculatorVersion: 1,
				billingAccountId: "acct-1",
				finishedAtMs: NOW - 39 * DAY,
				ourLegs: 0,
				ourCostUsdc: 0,
				ourPnlUsdc: 0,
				ourReturnPct: null,
				ourFeesUsdc: 0,
				targetLegs: 1,
				targetCostUsdc: 5,
				targetPnlUsdc: 5,
				targetReturnPct: 100,
				targetFeesUsdc: 0,
				entered: false,
				signedGapPct: null,
				absGapPct: null,
				rowHash: "old",
			};
			s.store.rows.set(s.store.rowKey(old), old);
			s.gamma.calls.length = 0;
			const before = s.dataApi.calls.length;
			await s.tick();
			const rebuilt = [...s.store.rows.values()].find(
				(r) => r.market === "ev-7" && r.calculatorVersion === 2,
			);
			expect(rebuilt).toMatchObject({ targetLegs: 1, entered: false });
			// The old version stays until retention expires it (30 days after the current one exists).
			expect(
				[...s.store.rows.values()].filter((r) => r.market === "ev-7"),
			).toHaveLength(2);
			expect(s.gamma.calls).toHaveLength(0);
			// Only the two hourly walks per wallet were read; the rebuild asked for nothing.
			expect(s.dataApi.calls.length - before).toBe(4);
			expect(s.lines.find((l) => l.phase === "tick")).toMatchObject({
				rebuild_markets: 1,
			});
		});

		it("logs a Gamma payout that poly_market_outcomes disagrees with, and still writes the row from Gamma", async () => {
			const s = setup();
			seedBooks(s);
			// Outcomes (the lifecycle store) calls market 1's yes token a loser; Gamma pays 1.
			s.store.outcomes = [
				{ conditionId: COND(1), tokenId: TOKEN(1, "yes"), payout: 0 },
				{ conditionId: COND(2), tokenId: TOKEN(2, "no"), payout: 1 },
			];
			const result = await s.tick();
			expect(result.resolutionDisagreements).toBe(1);
			expect(s.lines.find((l) => l.phase === "resolution_disagreement")).toMatchObject({
				event: "poly.market_delta.refresh",
				condition_id: COND(1),
				gamma_payout: 1,
				outcomes_payout: 0,
				winner: "gamma_for_delta_rows",
			});
			expect(s.lines.find((l) => l.phase === "tick")).toMatchObject({
				resolution_disagreements: 1,
			});
			// The count lives on the run rows of the wallets whose legs touch the condition.
			expect(
				s.store.runs
					.filter((r) => r.reason !== "abandoned")
					.map((r) => [r.walletAddress, r.resolutionDisagreements])
					.sort(),
			).toEqual([
				[T, 1],
				[O, 1],
			]);
			expect(s.lines.find((l) => l.phase === "retention")).toMatchObject({
				duration_ms: expect.any(Number),
			});
			expect(s.lines.find((l) => l.phase === "tick")).toMatchObject({
				retention_ms: expect.any(Number),
			});
			// The delta row uses Gamma's payout: ours +40%, target +100%.
			expect(
				[...s.store.rows.values()].find((r) => r.market === "ev-1"),
			).toMatchObject({ targetReturnPct: 100 });
			// Nothing is written to the lifecycle store: the fake has no write method for it.
		});

		it("closes a run left running by a dead process at the start of the next tick", async () => {
			const s = setup();
			seedBooks(s);
			s.store.runs.push({
				id: "00000000-0000-4000-8000-0000000000ff",
				walletAddress: T,
				calculatorVersion: 2,
				windowStartMs: NOW - 10 * DAY,
				windowEndMs: NOW - 3 * HOUR,
				startedAtMs: NOW - 3 * HOUR,
				endedAtMs: null,
				complete: false,
				reason: "running",
				pages: 0,
				requests: 0,
				changedLegs: 0,
				changedRows: 0,
				stuckEvents: 0,
				tombstonedLegs: 0,
				absentLegs: 0,
				droppedLegs: 0,
				resolutionDisagreements: 0,
			});
			const result = await s.tick();
			const dead = s.store.runs.find((r) => r.id.endsWith("ff"));
			expect(dead).toMatchObject({ reason: "abandoned" });
			expect(dead?.endedAtMs).not.toBeNull();
			expect(result.retention?.abandonedRuns).toBe(1);
		});

		it("runs one bounded retention pass per tick for the wallets whose walk was complete, and logs its counts", async () => {
			const s = setup();
			seedBooks(s);
			await s.tick();
			expect(s.store.retainCalls).toHaveLength(1);
			expect(s.store.retainCalls[0]).toMatchObject({
				calculatorVersion: 2,
				batch: 2_000,
			});
			expect([...(s.store.retainCalls[0]?.wallets ?? [])].sort()).toEqual(
				[O, T].sort(),
			);
			expect(s.lines.find((l) => l.phase === "retention")).toMatchObject({
				event: "poly.market_delta.refresh",
				unreferenced_legs: 0,
			});
		});
	});

	describe("first rows without waiting hours (catch-up)", () => {
		async function rateLimit(times: number, s: ReturnType<typeof setup>) {
			const { PolyDataApiRateLimitedError } = await import(
				"@cogni/poly-market-provider/adapters/polymarket"
			);
			const real = s.dataApi.listPage.bind(s.dataApi);
			let failed = 0;
			s.dataApi.listPage = async (wallet, params) => {
				if (failed < times) {
					failed += 1;
					throw new PolyDataApiRateLimitedError("/v2/positions", 1_000);
				}
				return real(wallet, params);
			};
		}

		it("walks our small wallet before the target's whale walk", async () => {
			const s = setup();
			seedBooks(s);
			await s.tick();
			expect(s.dataApi.calls[0]?.wallet).toBe(O);
			expect(s.dataApi.calls.at(-1)?.wallet).toBe(T);
			expect(s.store.runs.map((r) => r.walletAddress)).toEqual([O, T]);
		});

		it("waits out a rate limit and asks for the same page again instead of ending the walk", async () => {
			const s = setup();
			seedBooks(s);
			await rateLimit(3, s);
			const result = await s.tick();
			expect(result.wallets.every((w) => w.complete && w.reason !== "rate_limited")).toBe(true);
			expect(s.store.rows.size).toBe(2);
			// Three waits, each the reported cooldown (1 s) plus jitter (0 here), under the 30 s ceiling.
			const waits = s.sleeps.filter((ms) => ms >= 1_000);
			expect(waits).toEqual([1_000, 1_000, 1_000]);
		});

		it("ends a walk as rate_limited only after the wait budget, and the tick says catch up", async () => {
			const s = setup();
			seedBooks(s);
			await rateLimit(1_000, s);
			const result = await s.tick({ rateLimitMaxWaits: 2 });
			expect(result.wallets.every((w) => w.reason === "rate_limited")).toBe(true);
			expect(result.catchUp).toBe(true);
			expect(s.store.rows.size).toBe(0);
		});

		it("does not let a pending backfill block rows or the complete flag of the hourly windows", async () => {
			const s = setup();
			s.dataApi.books.set(O, []);
			s.dataApi.books.set(T, [
				closedRow(T, 1, { last_event_at: ago(4 * DAY) }),
				closedRow(T, 2, { last_event_at: ago(14 * DAY) }),
				closedRow(T, 3, { last_event_at: ago(25 * DAY) }),
			]);
			for (let i = 1; i <= 3; i += 1) s.gamma.markets.set(COND(i), gammaMarket(i));
			const result = await s.tick({ backfillDays: 30, backfillLegBudget: 1 });
			const target = result.wallets.find((w) => w.wallet === T);
			expect(target?.reason).toMatch(/^backfill_pending:\d+$/);
			// The hourly windows are whole, so the reading is available and the in-window market has its row.
			expect(target?.complete).toBe(true);
			expect([...s.store.rows.values()].map((r) => r.market)).toContain("ev-1");
			expect(result.catchUp).toBe(true);
		});

		it("ticks again after the short catch-up gap while incomplete, and after the hourly gap once complete", async () => {
			const s = setup();
			s.dataApi.books.set(O, []);
			s.dataApi.books.set(T, [
				closedRow(T, 1, { last_event_at: ago(4 * DAY) }),
				closedRow(T, 2, { last_event_at: ago(14 * DAY) }),
			]);
			for (let i = 1; i <= 2; i += 1) s.gamma.markets.set(COND(i), gammaMarket(i));
			const lim = { backfillDays: 30, backfillLegBudget: 1 };
			await s.tick(lim);
			s.advance(2 * 60_000);
			expect((await s.tick(lim)).skipped).toBe("ran_recently");
			s.advance(3 * 60_000);
			// 5 minutes after the first tick: runs, and walks one more backfill slice.
			expect((await s.tick(lim)).skipped).toBeNull();
			for (let i = 0; i < 12; i += 1) {
				s.advance(5 * 60_000);
				const r = await s.tick(lim);
				if (!r.catchUp) break;
			}
			// Backfill done and complete: the hourly gap applies again.
			s.advance(10 * 60_000);
			const again = await s.tick(lim);
			expect(again.skipped).toBe("ran_recently");
			expect(again.catchUp).toBe(false);
		});

		it("retries a rate-limited page at most 3 times, then ends the walk", async () => {
			const s = setup();
			seedBooks(s);
			await rateLimit(1_000, s);
			const result = await s.tick();
			expect(s.sleeps.filter((ms) => ms >= 1_000)).toHaveLength(3 * 2);
			expect(result.wallets.every((w) => w.reason === "rate_limited")).toBe(true);
		});

		it("yields to foreground reads before every request and before every retry", async () => {
			const s = setup();
			seedBooks(s);
			const events: string[] = [];
			s.dataApi.yieldToForeground = async () => {
				events.push("yield");
			};
			const { PolyDataApiRateLimitedError } = await import(
				"@cogni/poly-market-provider/adapters/polymarket"
			);
			const real = s.dataApi.listPage.bind(s.dataApi);
			let first = true;
			s.dataApi.listPage = async (wallet, params) => {
				events.push("page");
				if (first) {
					first = false;
					throw new PolyDataApiRateLimitedError("/v2/positions", 1_000);
				}
				return real(wallet, params);
			};
			await s.tick();
			// yield, page (429), wait, yield, page (ok): the retry yields too.
			expect(events.slice(0, 4)).toEqual(["yield", "page", "yield", "page"]);
			expect(events.filter((e) => e === "yield").length).toBe(
				events.filter((e) => e === "page").length,
			);
		});

		it("walks only the wallet whose last attempt is incomplete on a catch-up tick", async () => {
			const s = setup();
			s.dataApi.books.set(O, [closedRow(O, 1, { last_event_at: ago(4 * DAY) })]);
			s.dataApi.books.set(T, [
				closedRow(T, 1, { last_event_at: ago(4 * DAY) }),
				closedRow(T, 2, { last_event_at: ago(14 * DAY) }),
			]);
			for (let i = 1; i <= 2; i += 1) s.gamma.markets.set(COND(i), gammaMarket(i));
			const lim = { backfillDays: 30, backfillLegBudget: 1 };
			await s.tick(lim);
			const ourCalls = s.dataApi.calls.filter((c) => c.wallet === O).length;
			const ourRuns = s.store.runs.filter((r) => r.walletAddress === O).length;
			s.advance(5 * 60_000);
			const second = await s.tick(lim);
			expect(second.skipped).toBeNull();
			// Ours is settled: no request for it and no new run row; the target walks.
			expect(s.dataApi.calls.filter((c) => c.wallet === O).length).toBe(ourCalls);
			expect(s.store.runs.filter((r) => r.walletAddress === O)).toHaveLength(ourRuns);
			expect(s.dataApi.calls.some((c) => c.wallet === T)).toBe(true);
			// The pair's row still exists, written by the target's run from our stored legs.
			expect([...s.store.rows.values()].find((r) => r.market === "ev-1")).toMatchObject({
				entered: true,
			});
		});

		it("a wallet stuck at the page cap waits for the hourly tick", async () => {
			const s = setup();
			seedBooks(s);
			s.dataApi.pageSize = 1;
			s.dataApi.books.set(T, [
				closedRow(T, 1),
				closedRow(T, 3),
				closedRow(T, 4),
				redeemableRow(T, 2),
			]);
			const result = await s.tick({ hourlyMaxPages: 2 });
			expect(result.wallets.find((w) => w.wallet === T)?.reason).toBe("page_cap");
			expect(result.catchUp).toBe(false);
			s.advance(10 * 60_000);
			const again = await s.tick({ hourlyMaxPages: 2 });
			expect(again.skipped).toBe("ran_recently");
			expect(again.catchUp).toBe(false);
		});

		it("stops after the hourly request budget, and waits for the next hour once it is spent", async () => {
			const s = setup();
			seedBooks(s);
			const first = await s.tick({ hourlyRequestBudget: 3 });
			expect(s.dataApi.calls.length).toBeLessThanOrEqual(3);
			expect(first.wallets.some((w) => w.reason === "request_budget")).toBe(true);
			expect(s.store.runs.reduce((n, r) => n + r.requests, 0)).toBeLessThanOrEqual(3);
			s.advance(55 * 60_000);
			const second = await s.tick({ hourlyRequestBudget: 3 });
			expect(second.skipped).toBe("budget_spent");
			s.advance(10 * 60_000);
			expect((await s.tick({ hourlyRequestBudget: 3 })).skipped).toBeNull();
		});

		it("stops catching up after 6 incomplete attempts and logs catchup_exhausted", async () => {
			const s = setup();
			seedBooks(s);
			await rateLimit(1_000_000, s);
			const lim = { rateLimitPageRetries: 0 };
			let last = await s.tick(lim);
			for (let i = 1; i < 6; i += 1) {
				expect(last.catchUp).toBe(true);
				s.advance(5 * 60_000);
				last = await s.tick(lim);
			}
			// The sixth incomplete attempt in a row ends catch-up.
			expect(last.catchUp).toBe(false);
			expect(s.lines.some((l) => l.phase === "catchup_exhausted")).toBe(true);
			s.advance(5 * 60_000);
			expect((await s.tick(lim)).skipped).toBe("ran_recently");
		});

		it("schedules the next tick: 5 minutes while catching up, an hour once whole", () => {
			const HOUR_MS = 3_600_000;
			const FIVE = 300_000;
			expect(nextTickDelayMs({ skipped: null, catchUp: true }, HOUR_MS, FIVE)).toBe(FIVE);
			expect(nextTickDelayMs({ skipped: null, catchUp: false }, HOUR_MS, FIVE)).toBe(HOUR_MS);
			expect(nextTickDelayMs({ skipped: "ran_recently", catchUp: true }, HOUR_MS, FIVE)).toBe(60_000);
			expect(nextTickDelayMs({ skipped: "ran_recently", catchUp: false }, HOUR_MS, FIVE)).toBe(HOUR_MS);
			expect(nextTickDelayMs({ skipped: "no_pairs" }, HOUR_MS, FIVE)).toBe(HOUR_MS);
			// A tick that threw is retried soon.
			expect(nextTickDelayMs(null, HOUR_MS, FIVE)).toBe(FIVE);
		});
	});
});
