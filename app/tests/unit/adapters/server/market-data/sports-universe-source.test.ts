// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The process-wide shared sports-universe source (task.1791071173): one
 * covering Gamma read per freshness window serves every caller its own
 * window's rows; expired snapshots are never served; concurrent misses join;
 * failures are not cached; truncation reaches every caller.
 */

import { describe, expect, it } from "vitest";

import {
	GAMMA_SOCCER_TAG_ID,
	GammaLiveGameClient,
} from "@/adapters/server/market-data/gamma-live-game";
import {
	createSportsUniverseSource,
	SPORTS_UNIVERSE_TTL_MS,
} from "@/adapters/server/market-data/sports-universe-source";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-19T20:00:00.000Z");
const LOOKBACK = 4 * HOUR;

interface FakeRow {
	readonly conditionId: string;
	readonly sportsMarketType: string;
	readonly endDate: string;
	readonly soccer: boolean;
	readonly slug: string;
}

/** Rows across every band edge: -6 h to +8 d, each type, some soccer-tagged. */
function fakeRows(): FakeRow[] {
	const rows: FakeRow[] = [];
	const offsetsH = [
		-6, -3.9, -1, 0.5, 1.5, 3, 5, 11, 13, 20, 26, 30, 6 * 24 - 5, 6 * 24, 7 * 24,
		7 * 24 + 2, 7 * 24 + 23, 8 * 24 + 1,
	];
	let n = 0;
	for (const h of offsetsH) {
		for (const type of ["moneyline", "spreads", "totals"]) {
			for (const soccer of [false, true]) {
				n++;
				rows.push({
					conditionId: `0x${n.toString(16).padStart(4, "0")}`,
					sportsMarketType: type,
					endDate: new Date(T0 + h * HOUR).toISOString(),
					soccer,
					slug: `${soccer ? "epl" : "nba"}-g${n}`,
				});
			}
		}
	}
	return rows;
}

/** A Gamma `/markets/keyset` fake that honors type, tag and end-date filters. */
function fakeGamma(rows: readonly FakeRow[], opts: { failWith?: () => boolean } = {}) {
	const calls: string[] = [];
	const fetchImpl = (async (input: string) => {
		calls.push(input);
		if (opts.failWith?.())
			return { ok: false, status: 503, json: async () => ({}) } as Response;
		const url = new URL(input);
		const type = url.searchParams.get("sports_market_types");
		const tag = url.searchParams.get("tag_id");
		const min = Date.parse(url.searchParams.get("end_date_min") ?? "");
		const max = Date.parse(url.searchParams.get("end_date_max") ?? "");
		const limit = Number(url.searchParams.get("limit"));
		const after = Number(url.searchParams.get("after_cursor") ?? "0");
		const matching = rows.filter((row) => {
			const end = Date.parse(row.endDate);
			return (
				row.sportsMarketType === type &&
				(tag === null || (tag === GAMMA_SOCCER_TAG_ID && row.soccer)) &&
				end >= min &&
				end <= max
			);
		});
		const page = matching.slice(after, after + limit);
		const next = after + limit < matching.length ? String(after + limit) : null;
		return {
			ok: true,
			status: 200,
			json: async () => ({
				markets: page.map((row) => ({
					conditionId: row.conditionId,
					sportsMarketType: row.sportsMarketType,
					endDate: row.endDate,
					closed: false,
					events: [{ id: row.conditionId, slug: row.slug }],
				})),
				...(next === null ? {} : { next_cursor: next }),
			}),
		} as Response;
	}) as unknown as typeof fetch;
	return { calls, fetchImpl };
}

function silentLogger() {
	const lines: Record<string, unknown>[] = [];
	return {
		lines,
		info: (obj: Record<string, unknown>) => lines.push(obj),
		warn: (obj: Record<string, unknown>) => lines.push(obj),
	};
}

function windowAt(nowMs: number, lookaheadMs: number) {
	return {
		endDateMin: new Date(nowMs - LOOKBACK),
		endDateMax: new Date(nowMs + lookaheadMs),
	};
}

const ids = (markets: readonly { conditionId: string }[]) =>
	markets.map((m) => m.conditionId).sort();

describe("createSportsUniverseSource", () => {
	it("serves every caller exactly its own window's rows from one covering read", async () => {
		const rows = fakeRows();
		const gamma = fakeGamma(rows);
		let clock = T0;
		const client = new GammaLiveGameClient({
			fetchImpl: gamma.fetchImpl,
			now: () => clock,
		});
		const logger = silentLogger();
		const source = createSportsUniverseSource({
			client,
			logger,
			now: () => clock,
		});
		// Prime the demand with every lookahead the lanes use, then compare.
		const lookaheads = [HOUR, 4 * HOUR, 24 * HOUR];
		for (const la of lookaheads) await source.read(windowAt(clock, la));
		const reads = logger.lines.length;
		clock += 20_000;
		for (const la of lookaheads) {
			const shared = await source.read(windowAt(clock, la));
			const direct = await new GammaLiveGameClient({
				fetchImpl: fakeGamma(rows).fetchImpl,
				now: () => clock,
			}).readSportsUniverse(windowAt(clock, la));
			expect(ids(shared.markets)).toEqual(ids(direct.markets));
			expect(shared.markets.length).toBeGreaterThan(0);
		}
		// The three lookaheads were served from cache, with no new Gamma read.
		expect(logger.lines.length).toBe(reads);
	});

	it("reads Gamma once per ttl however many lanes ask", async () => {
		const gamma = fakeGamma(fakeRows());
		let clock = T0;
		const logger = silentLogger();
		const source = createSportsUniverseSource({
			client: new GammaLiveGameClient({ fetchImpl: gamma.fetchImpl, now: () => clock }),
			logger,
			now: () => clock,
		});
		// 26 lanes, staggered across two minutes, each reading every 60 s.
		for (let second = 0; second < 120; second++) {
			clock = T0 + second * 1_000;
			const lanes = Array.from({ length: 26 }, (_, lane) => lane).filter(
				(lane) => (lane * 7) % 60 === second % 60,
			);
			for (const _ of lanes) await source.read(windowAt(clock, 4 * HOUR));
		}
		const universeReads = logger.lines.filter(
			(line) => line.event === "poly.market_universe.read",
		);
		expect(universeReads.length).toBeLessThanOrEqual(
			Math.ceil((120_000 / SPORTS_UNIVERSE_TTL_MS) * 1.01),
		);
		expect(universeReads.every((line) => line.outcome === "ok")).toBe(true);
		// Gamma requests = the shared reads' pages, not 52 lane reads' pages.
		expect(gamma.calls.length).toBe(
			universeReads.reduce((sum, line) => sum + Number(line.pages), 0),
		);
		// Serves logged before each read: every lane read but the read-starting ones.
		expect(
			universeReads.reduce(
				(sum, line) => sum + Number(line.served_since_last_read),
				0,
			),
		).toBeGreaterThan(30);
	});

	it("never serves an expired snapshot, and caches no failure", async () => {
		let fail = false;
		const gamma = fakeGamma(fakeRows(), { failWith: () => fail });
		let clock = T0;
		const logger = silentLogger();
		const source = createSportsUniverseSource({
			client: new GammaLiveGameClient({ fetchImpl: gamma.fetchImpl, now: () => clock }),
			logger,
			now: () => clock,
		});
		const first = await source.read(windowAt(clock, HOUR));
		expect(first.readStartedAtMs).toBe(T0);
		clock += SPORTS_UNIVERSE_TTL_MS + 1;
		fail = true;
		await expect(source.read(windowAt(clock, HOUR))).rejects.toThrow(
			"gamma_http_503",
		);
		await expect(source.read(windowAt(clock, HOUR))).rejects.toThrow(
			"gamma_http_503",
		);
		fail = false;
		const recovered = await source.read(windowAt(clock, HOUR));
		expect(recovered.readStartedAtMs).toBe(clock);
		expect(
			logger.lines.filter((line) => line.outcome === "error").length,
		).toBe(2);
	});

	it("joins concurrent misses to one in-flight read", async () => {
		const gamma = fakeGamma(fakeRows());
		const logger = silentLogger();
		const source = createSportsUniverseSource({
			client: new GammaLiveGameClient({ fetchImpl: gamma.fetchImpl, now: () => T0 }),
			logger,
			now: () => T0,
		});
		const results = await Promise.all(
			Array.from({ length: 10 }, () => source.read(windowAt(T0, HOUR))),
		);
		expect(logger.lines).toHaveLength(1);
		expect(logger.lines[0]?.joined).toBe(9);
		for (const result of results)
			expect(ids(result.markets)).toEqual(ids(results[0]?.markets ?? []));
	});

	it("reads again when a caller asks past the covering window, and reports truncation to every caller", async () => {
		const read = {
			markets: [],
			truncatedByType: { "all:totals": 6_000 },
			pageCapRows: 6_000,
			pages: 60,
		};
		const asked: { band1Max: number }[] = [];
		const logger = silentLogger();
		const source = createSportsUniverseSource({
			client: {
				readSportsUniverseBands: async (bands) => {
					asked.push({ band1Max: bands.band1.endDateMax.getTime() });
					return { ...read, bands, bandOf: new Map() };
				},
			},
			logger,
			now: () => T0,
		});
		const short = await source.read(windowAt(T0, HOUR));
		expect(short.truncatedByType).toEqual({ "all:totals": 6_000 });
		// Band 1 is floored at now + 12 h, so a 24 h lookahead is not covered.
		const long = await source.read(windowAt(T0, 24 * HOUR));
		expect(long.truncatedByType).toEqual({ "all:totals": 6_000 });
		expect(asked).toHaveLength(2);
		expect(asked[1]?.band1Max).toBeGreaterThanOrEqual(T0 + 24 * HOUR);
		// Both lookaheads are now in the demand: either is served from cache.
		await source.read(windowAt(T0, HOUR));
		await source.read(windowAt(T0, 24 * HOUR));
		expect(asked).toHaveLength(2);
	});
});

describe("GammaLiveGameClient.readSportsUniverse after the banded refactor", () => {
	it("still reads every list's band and labels soccer rows", async () => {
		const rows = fakeRows();
		const client = new GammaLiveGameClient({
			fetchImpl: fakeGamma(rows).fetchImpl,
			now: () => T0,
		});
		const universe = await client.readSportsUniverse(windowAt(T0, HOUR));
		const expected = rows.filter((row) => {
			const end = Date.parse(row.endDate);
			const band1 = end >= T0 - LOOKBACK && end <= T0 + 12 * HOUR;
			const band2 =
				row.sportsMarketType === "moneyline" &&
				end >= T0 - LOOKBACK + 6 * DAY &&
				end <= T0 + HOUR + 7 * DAY;
			return band1 || band2;
		});
		expect(ids(universe.markets)).toEqual(ids(expected));
		const soccer = universe.markets.filter((m) => m.sportTag === "soccer");
		expect(soccer.length).toBeGreaterThan(0);
		expect(soccer.every((m) => m.requiresLivePeriod === true)).toBe(true);
	});
});
