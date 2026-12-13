// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The v0 market-ranking selector (task.1791071081): the ranked universe's
 * exclusion reasons, the pure ranker's determinism on a 30-market fixture,
 * neg-risk eligibility, the slot hysteresis, and the lane's ranked selector
 * (one `poly.market_maker.rank` line per re-rank, releases after 3 strikes).
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_MARKET_MAKER_CONFIG } from "@/features/copy-trade/market-maker/plan";
import {
	MARKET_RANKER_CONFIG,
	type MarketRankInput,
	rankMarkets,
} from "@/features/copy-trade/market-maker/rank-markets";
import {
	buildMarketMakerUniverse,
	type MarketMakerGameMarket,
} from "@/features/copy-trade/market-maker-lane/facts-feed";
import { startMarketMakerLane } from "@/features/copy-trade/market-maker-lane/lane";

const NOW = Date.parse("2026-12-13T03:00:00Z");
const STARTED = "2026-12-13T02:30:00Z";

const cid = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

function game(
	n: number,
	over: Partial<MarketMakerGameMarket> & {
		period?: string | null;
		ended?: boolean | null;
		startedAt?: string | null;
	} = {},
): MarketMakerGameMarket {
	const { period, ended, startedAt, ...rest } = over;
	const sportTag = rest.sportTag ?? "nba";
	return {
		conditionId: cid(n),
		sportsMarketType: "moneyline",
		acceptingOrders: true,
		closed: false,
		eventSlug: `${sportTag === "soccer" ? "epl" : sportTag}-g${n}-2026-12-13`,
		marketSlug: `${sportTag}-g${n}`,
		volumeUsd: 10_000 * n,
		tickSize: 0.01,
		sportTag,
		bestBid: 0.48,
		bestAsk: 0.49,
		liquidityUsd: 5_000,
		negRisk: false,
		outcomeCount: 2,
		state: {
			teams: [],
			period:
				period === undefined ? (sportTag === "soccer" ? "2H" : "Q2") : period,
			ended: ended === undefined ? false : ended,
			score: null,
			startedAt: startedAt === undefined ? STARTED : startedAt,
			finishedAt: null,
			sport: sportTag,
		},
		...rest,
	};
}

/**
 * 30 listed markets: 6 soccer team wins (neg-risk), 4 soccer spreads, 6 NBA
 * totals (one game with two lines), 6 NBA moneylines, 2 NHL moneylines, and 6
 * that the universe excludes (draw, pre-game, ended, tick, shape, no book).
 */
function fixture30(): MarketMakerGameMarket[] {
	const out: MarketMakerGameMarket[] = [];
	for (let n = 1; n <= 6; n++) {
		out.push(game(n, { sportTag: "soccer", negRisk: true }));
	}
	for (let n = 7; n <= 10; n++) {
		out.push(game(n, { sportTag: "soccer", sportsMarketType: "spreads" }));
	}
	for (let n = 11; n <= 16; n++) {
		out.push(game(n, { sportsMarketType: "totals" }));
	}
	// A second total line on game 16's event, busier: game 16's line is secondary.
	out[out.length - 1] = {
		...(out[out.length - 1] as MarketMakerGameMarket),
		eventSlug: "nba-g15-2026-12-13",
	};
	for (let n = 17; n <= 22; n++) out.push(game(n));
	out.push(game(23, { sportTag: "nhl" }), game(24, { sportTag: "nhl" }));
	out.push(
		game(25, { sportTag: "soccer", marketSlug: "epl-g25-draw", negRisk: true }),
		game(26, { startedAt: "2026-12-13T04:00:00Z" }),
		game(27, { ended: true }),
		game(28, { tickSize: 0.001 }),
		game(29, { outcomeCount: 3 }),
		game(30, { bestBid: null }),
	);
	return out;
}

function shuffled<T>(items: readonly T[], seed: number): T[] {
	const out = [...items];
	let s = seed;
	for (let i = out.length - 1; i > 0; i--) {
		s = (s * 1103515245 + 12345) % 2147483648;
		const j = s % (i + 1);
		[out[i], out[j]] = [out[j] as T, out[i] as T];
	}
	return out;
}

describe("buildMarketMakerUniverse", () => {
	it("keeps every live two-outcome market and names one reason per excluded market", () => {
		const universe = buildMarketMakerUniverse(fixture30(), NOW);
		expect(universe.eligible).toHaveLength(23);
		expect(
			Object.fromEntries(
				universe.excluded.map((ex) => [ex.conditionId, ex.reason]),
			),
		).toEqual({
			[cid(15)]: "secondary_line",
			[cid(25)]: "soccer_draw",
			[cid(26)]: "pre_game",
			[cid(27)]: "ended",
			[cid(28)]: "tick_not_001",
			[cid(29)]: "unsupported_shape",
			[cid(30)]: "no_book",
		});
	});

	it("excludes closed, not accepting, no game state, a soccer game without a live period, and a duplicate", () => {
		const universe = buildMarketMakerUniverse(
			[
				game(1, { closed: true }),
				game(2, { acceptingOrders: false }),
				game(3, { state: null }),
				game(4, { sportTag: "soccer", period: null }),
				game(5, { sportTag: "soccer", ended: null }),
				game(6),
				game(6, { sportTag: "soccer" }),
			],
			NOW,
		);
		expect(universe.excluded.map((ex) => ex.reason)).toEqual([
			"closed",
			"not_accepting_orders",
			"no_game_state",
			"no_live_period",
			"no_live_period",
			"duplicate",
		]);
		// The duplicate keeps its soccer-tagged row.
		expect(universe.eligible).toEqual([
			expect.objectContaining({ conditionId: cid(6), sport: "soccer" }),
		]);
	});

	it("includes neg-risk markets (soccer team wins of a 3-way event)", () => {
		const universe = buildMarketMakerUniverse(fixture30(), NOW);
		const negRisk = universe.eligible.filter((m) => m.negRisk);
		expect(negRisk.map((m) => m.conditionId)).toEqual(
			[1, 2, 3, 4, 5, 6].map(cid),
		);
	});
});

describe("rankMarkets", () => {
	const markets = buildMarketMakerUniverse(fixture30(), NOW).eligible;
	const request = {
		markets,
		nowMs: NOW,
		liveSlots: 8,
		paperSlots: 5,
		held: [],
	};

	it("ranks a 30-market fixture into a deterministic top X: soccer moneyline, soccer spread, NBA total, NBA moneyline, then unmeasured leagues", () => {
		const result = rankMarkets(request);
		expect(result.live).toEqual([6, 5, 4, 3, 2, 1, 10, 9].map(cid));
		expect(result.paper).toEqual([8, 7, 16, 14, 13].map(cid));
		const order = result.ranked.map((m) => `${m.sport}:${m.marketType}`);
		expect(order.indexOf("nba:totals")).toBeLessThan(
			order.indexOf("nba:moneyline"),
		);
		expect(order.lastIndexOf("nba:moneyline")).toBeLessThan(
			order.indexOf("nhl:moneyline"),
		);
		expect(result.ranked.at(-1)).toMatchObject({
			sport: "nhl",
			priorCents: MARKET_RANKER_CONFIG.unmeasuredPriorCents,
		});
		expect(result.ranked[0]).toMatchObject({
			rank: 1,
			priorCents: 6.43,
			spreadCents: 1,
			negRisk: true,
			minutesRemaining: 85,
		});
	});

	it("is byte-identical across calls and any input order", () => {
		const first = JSON.stringify(rankMarkets(request));
		for (const seed of [1, 7, 42]) {
			expect(
				JSON.stringify(
					rankMarkets({ ...request, markets: shuffled(markets, seed) }),
				),
			).toBe(first);
		}
	});

	it("keeps a held market inside X+5, strikes it below, and releases it on the third consecutive strike", () => {
		// The lowest-ranked market (an unmeasured NHL moneyline) is far below X + 5.
		const low = rankMarkets(request).ranked.at(-1)?.conditionId as string;
		let strikes = 0;
		const verdicts: string[] = [];
		for (let i = 0; i < 3; i++) {
			const r = rankMarkets({
				...request,
				held: [{ conditionId: low, strikes }],
			});
			const kept = r.keep.find((k) => k.conditionId === low);
			verdicts.push(kept ? `keep:${kept.strikes}` : "release");
			strikes = kept?.strikes ?? 0;
			if (kept) expect(r.live).toContain(low);
		}
		expect(verdicts).toEqual(["keep:1", "keep:2", "release"]);

		// Rank X+3 is inside the band: kept, strikes reset.
		const inBand = rankMarkets(request).ranked[8 + 3 - 1]
			?.conditionId as string;
		const r = rankMarkets({
			...request,
			held: [{ conditionId: inBand, strikes: 2 }],
		});
		expect(r.keep).toEqual([{ conditionId: inBand, rank: 11, strikes: 0 }]);
		// It holds a slot, so only X - 1 admits fit; the admit list stays top X.
		expect(r.live).toHaveLength(8);
		expect(r.live[0]).toBe(inBand);
		expect(r.admit).toEqual([6, 5, 4, 3, 2, 1, 10, 9].map(cid));

		// A held market that left the universe takes a strike too.
		const gone = rankMarkets({
			...request,
			held: [{ conditionId: cid(99), strikes: 2 }],
		});
		expect(gone.release).toEqual([
			{ conditionId: cid(99), rank: null, strikes: 3 },
		]);
	});

	it("freezes the league prior from the PR #460 evidence bundle", () => {
		expect(MARKET_RANKER_CONFIG.leaguePriorCents).toEqual({
			"soccer:moneyline": 6.43,
			"soccer:spreads": 5.2,
			"nba:totals": 1.63,
			"nba:spreads": 0.38,
			"nba:moneyline": -0.64,
		});
		expect(Object.isFrozen(MARKET_RANKER_CONFIG.leaguePriorCents)).toBe(true);
	});

	it("scores a wide or unknown top of book below a tight one, all else equal", () => {
		const base: MarketRankInput = {
			conditionId: cid(1),
			eventSlug: "nba-a",
			sport: "nba",
			marketType: "totals",
			negRisk: false,
			volumeUsd: 1000,
			bestBid: 0.48,
			bestAsk: 0.49,
			liquidityUsd: 1000,
			startedAtMs: NOW,
		};
		const r = rankMarkets({
			markets: [
				{ ...base, conditionId: cid(3), bestBid: null },
				{ ...base, conditionId: cid(2), bestAsk: 0.55 },
				base,
			],
			nowMs: NOW,
			liveSlots: 3,
			paperSlots: 0,
			held: [],
		});
		expect(r.ranked.map((m) => m.conditionId)).toEqual([1, 2, 3].map(cid));
		expect(r.ranked.map((m) => m.spreadCents)).toEqual([1, 7, null]);
	});
});

describe("ranked_universe lane selector", () => {
	it("admits the top X, logs one rank line per re-rank, and releases a market after three re-ranks below the band", async () => {
		const timers: Array<() => void> = [];
		const started: string[] = [];
		const stopped: string[] = [];
		const lines: Array<Record<string, unknown>> = [];
		const capture = {
			debug() {},
			info(fields: Record<string, unknown>) {
				lines.push(fields);
			},
			warn(fields: Record<string, unknown>) {
				lines.push(fields);
			},
			error(fields: Record<string, unknown>) {
				lines.push(fields);
			},
			child() {
				return capture;
			},
		};
		let listed = fixture30();
		const lane = startMarketMakerLane({
			lane: {
				lane: "candidate-a",
				billingAccountId: "acct",
				createdByUserId: "user",
				venue: "live",
				market: { kind: "ranked_universe", liveSlots: 3, paperSlots: 2 },
				config: DEFAULT_MARKET_MAKER_CONFIG,
				maxMarkets: 20,
			},
			plannerDigest: "digest-1",
			listGameMarkets: async () => listed,
			readConditionTokens: async () => [
				{ tokenId: "1", outcome: "A" },
				{ tokenId: "2", outcome: "B" },
			],
			createFeed: (assignment) => ({
				current: () => ({
					conditionId: assignment.conditionId,
					tokens: [],
					game: {
						startedAtMs: 0,
						ended: false,
						period: "2H",
						observedAtMs: NOW,
					},
				}),
				subscribe: () => () => {},
				stop() {},
				refresh: async () => {},
				bookQuality: () => ({}),
			}),
			startJob: (assignment) => {
				started.push(assignment.conditionId);
				return {
					state: () => "resting",
					stop: async () => {
						stopped.push(assignment.conditionId);
					},
				};
			},
			logger: capture,
			now: () => NOW,
			setTimeout: ((fn: () => void) => {
				timers.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const settle = async () => {
			for (let i = 0; i < 3; i++) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		};
		const run = async () => {
			timers.shift()?.();
			await settle();
		};
		const rankLines = () =>
			lines.filter((l) => l.event === "poly.market_maker.rank");
		await settle();
		expect(started).toEqual([6, 5, 4].map(cid));
		expect(rankLines()).toHaveLength(1);
		expect(rankLines()[0]).toMatchObject({
			ranker_version: "market-ranker/v0",
			planner_digest: "digest-1",
			x: 3,
			y: 2,
			hysteresis:
				"a quoted market keeps its slot until ended or until it ranks below X+5 for 3 consecutive re-ranks",
			eligible: 23,
			excluded_count: 7,
			excluded_by_reason: expect.objectContaining({ soccer_draw: 1 }),
			paper: [3, 2].map(cid),
		});
		const chosen = rankLines()[0]?.chosen as Array<Record<string, unknown>>;
		expect(chosen[0]).toMatchObject({
			condition_id: cid(6),
			held: false,
			rank: 1,
			sport: "soccer",
			market_type: "moneyline",
			prior_cents: 6.43,
			neg_risk: true,
		});
		expect(rankLines()[0]?.excluded_head).toHaveLength(5);

		// Soccer game 6 drops out of the list: its slot holds for two re-ranks,
		// then frees on the third; the next top-X market takes it.
		listed = listed.filter((g) => g.conditionId !== cid(6));
		await run();
		await run();
		expect(stopped).toEqual([]);
		expect(rankLines()).toHaveLength(3);
		await run();
		expect(stopped).toEqual([cid(6)]);
		expect(lines).toContainEqual(
			expect.objectContaining({
				phase: "market_released",
				reason: "rank_hysteresis",
				condition_id: cid(6),
				strikes: 3,
			}),
		);
		expect(started).toEqual([6, 5, 4, 3].map(cid));
		expect(rankLines()).toHaveLength(4);
		await lane.stop();
	});
});
