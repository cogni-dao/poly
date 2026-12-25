// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The v1 market-ranking selector (task.1791071081, task.1791071109): the ranked
 * universe's exclusion reasons, pure v1 admission gates (liquidity, volume,
 * spread, sport/line quality, clock, core odds), held-market preservation &
 * held-slot preservation, determinism, and the lane's ranked selector.
 */

import { describe, expect, it } from "vitest";

import {
	classifyGammaMarketLifecycle,
	GAMMA_SOCCER_TAG_ID,
	GAMMA_UNIVERSE_PAGE_CAP_ROWS,
	GammaLiveGameClient,
	parseGammaMarketGames,
} from "@/adapters/server/market-data/gamma-live-game";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	isMarketAdmissibleForV1,
	MARKET_RANKER_CONFIG,
	type MarketRankInput,
	rankMarkets,
	scoreMarket,
} from "@/features/algorithms/market-maker";
import {
	buildMarketMakerUniverse,
	type MarketMakerGameMarket,
	startMarketMakerLane,
} from "@/features/algorithms/market-maker/runtime";

const NOW = Date.parse("2026-12-13T03:00:00Z");
const STARTED = "2026-12-13T02:30:00Z";

const cid = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

function game(
	n: number,
	over: Partial<MarketRankInput> &
		Partial<MarketMakerGameMarket> & {
			period?: string | null;
			ended?: boolean | null;
			startedAt?: string | null;
		} = {},
): MarketMakerGameMarket {
	const { period, ended, startedAt, ...rest } = over;
	const sportTag = rest.sportTag ?? "nba";
	const resolvedPeriod =
		period === undefined ? (sportTag === "soccer" ? "2H" : "Q2") : period;
	const resolvedEnded = ended === undefined ? false : ended;
	const resolvedStartedAt = startedAt === undefined ? STARTED : startedAt;
	const requiresLivePeriod = rest.requiresLivePeriod ?? sportTag === "soccer";
	const normalized = classifyGammaMarketLifecycle({
		closed: rest.closed ?? false,
		ended: resolvedEnded,
		period: resolvedPeriod,
		startedAt: resolvedStartedAt,
		requiresLivePeriod,
		nowMs: NOW,
	});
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
		lifecyclePhase: rest.lifecyclePhase ?? normalized.lifecyclePhase,
		requiresLivePeriod,
		openingLive: rest.openingLive ?? normalized.openingLive,
		state: {
			teams: [],
			period: resolvedPeriod,
			ended: resolvedEnded,
			score: null,
			startedAt: resolvedStartedAt,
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

	it("excludes a draw moneyline even when it was read without the soccer tag", () => {
		const universe = buildMarketMakerUniverse(
			[game(1, { sportTag: "epl", marketSlug: "epl-ars-che-2026-12-13-draw" })],
			NOW,
		);
		expect(universe.excluded).toEqual([
			expect.objectContaining({ conditionId: cid(1), reason: "soccer_draw" }),
		]);
	});

	it("excludes lifecycleFeed=none as no_live_feed in both pre_start and live stages while preserving absent/unknown/live (bug.5345)", () => {
		const rows = [
			game(1, { sportTag: "bkkbl", lifecycleFeed: "none" }),
			game(2, { sportTag: "nba", lifecycleFeed: "live" }),
			game(3, { sportTag: "nhl", lifecycleFeed: "unknown" }),
			game(4, { sportTag: "cbb" }),
		];
		for (const admissionStage of ["pre_start", "live"] as const) {
			const universe = buildMarketMakerUniverse(rows, NOW, { admissionStage });
			expect(universe.excluded).toEqual([
				expect.objectContaining({
					conditionId: cid(1),
					reason: "no_live_feed",
				}),
			]);
			expect(universe.eligible.map((m) => m.conditionId)).toEqual([
				cid(2),
				cid(3),
				cid(4),
			]);
		}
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

	it("ranks a 30-market fixture under uniform microstructure gates and bounded priors: soccer ML/spreads interleave and all >=$3k pairs (including nba:totals) admit", () => {
		const result = rankMarkets(request);
		expect(result.version).toBe("market-ranker/v1.2");
		expect(result.live).toEqual([6, 10, 9, 5, 8, 4, 7, 3].map(cid));
		expect(result.paper).toEqual([2, 16, 14, 13, 12].map(cid));
		const order = result.ranked.map((m) => `${m.sport}:${m.marketType}`);
		expect(order).toContain("nba:totals");
		expect(order.lastIndexOf("nba:totals")).toBeLessThan(
			order.indexOf("nhl:moneyline"),
		);
		expect(order.indexOf("nhl:moneyline")).toBeGreaterThan(
			order.lastIndexOf("soccer:spreads"),
		);
		expect(order.lastIndexOf("nhl:moneyline")).toBeLessThan(
			order.indexOf("nba:moneyline"),
		);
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

	it("keeps every held market (even one below v1 admission gates or far below X) and never releases by rank (bug.5202)", () => {
		// Wait-listed thin market (cid 98 @ $2,999 liq, 12c spread, 0.10 extreme-tail mid) cannot be admitted non-held,
		// but once already held it remains in `ranked` and keeps its slot on every re-rank.
		const heldThin = {
			...(markets.find((m) => m.conditionId === cid(23)) as MarketRankInput),
			conditionId: cid(98),
			liquidityUsd: 2_999,
			volumeUsd: 1_000,
			bestBid: 0.04,
			bestAsk: 0.16,
		};
		for (let i = 0; i < 4; i++) {
			const r = rankMarkets({
				...request,
				markets: [...markets, heldThin],
				held: [{ conditionId: cid(98) }],
			});
			expect(r.admit).not.toContain(cid(98));
			expect(r.keep.map((k) => k.conditionId)).toEqual([cid(98)]);
			expect(r.live).toContain(cid(98));
			expect(r).not.toHaveProperty("release");
		}

		// Rank X+3 (11, cid 14): kept with its rank.
		const inBand = rankMarkets(request).ranked[8 + 3 - 1]
			?.conditionId as string;
		const r = rankMarkets({
			...request,
			held: [{ conditionId: inBand }],
		});
		expect(r.keep).toEqual([{ conditionId: inBand, rank: 11 }]);
		// It holds a slot, so only X - 1 admits fit; the admit list stays top X.
		expect(r.live).toHaveLength(8);
		expect(r.live[0]).toBe(inBand);
		expect(r.admit).toEqual([6, 10, 9, 5, 8, 4, 7, 3].map(cid));

		// A held market that left the universe keeps its slot with rank null
		// (the lane's slot yield reads null as worst).
		const gone = rankMarkets({
			...request,
			held: [{ conditionId: cid(99) }, { conditionId: inBand }],
		});
		expect(gone.keep).toEqual([
			{ conditionId: inBand, rank: 11 },
			{ conditionId: cid(99), rank: null },
		]);
	});

	it("freezes bounded league priors, uniform $3k floor, empty default blocklists, and immutable collections", () => {
		expect(MARKET_RANKER_CONFIG.leaguePriorCents).toEqual({
			"soccer:moneyline": 6.43,
			"soccer:spreads": 5.2,
			"nba:totals": 1.63,
			"nba:spreads": 0.38,
			"nba:moneyline": -0.64,
		});
		expect(MARKET_RANKER_CONFIG.priorWeight).toBe(0.15);
		expect(MARKET_RANKER_CONFIG.maxPriorScoreAbs).toBe(1);
		expect(MARKET_RANKER_CONFIG.minLiquidityUsd).toBe(3_000);
		expect(MARKET_RANKER_CONFIG.minMajorFallbackLiquidityUsd).toBe(3_000);
		expect(MARKET_RANKER_CONFIG.blockedSports).toEqual([]);
		expect(MARKET_RANKER_CONFIG.blockedMarketPairs).toEqual([]);
		expect(MARKET_RANKER_CONFIG.coreAllowedMarketPairs).toEqual([]);
		expect(Object.isFrozen(MARKET_RANKER_CONFIG)).toBe(true);
		expect(Object.isFrozen(MARKET_RANKER_CONFIG.leaguePriorCents)).toBe(true);
		expect(Object.isFrozen(MARKET_RANKER_CONFIG.expectedGameMinutes)).toBe(
			true,
		);
		expect(Object.isFrozen(MARKET_RANKER_CONFIG.spreadCurveKnots)).toBe(true);
		for (const knot of MARKET_RANKER_CONFIG.spreadCurveKnots) {
			expect(Object.isFrozen(knot)).toBe(true);
		}
		expect(Object.isFrozen(MARKET_RANKER_CONFIG.blockedSports)).toBe(true);
		expect(Object.isFrozen(MARKET_RANKER_CONFIG.blockedMarketPairs)).toBe(true);
		expect(Object.isFrozen(MARKET_RANKER_CONFIG.coreAllowedMarketPairs)).toBe(
			true,
		);
		expect("majorFallbackSports" in MARKET_RANKER_CONFIG).toBe(false);
		expect(MARKET_RANKER_CONFIG.marketTypeScore).toEqual({
			moneyline: 0,
			spreads: 0,
			totals: 0,
		});
		expect(MARKET_RANKER_CONFIG.unmeasuredMarketTypeScore).toBe(0);
		expect(Object.isFrozen(MARKET_RANKER_CONFIG.marketTypeScore)).toBe(true);
	});

	it("v1.2 keeps the type term neutral: no type is demoted, a clearly better book wins on microstructure, and a lines-only slate still fills", () => {
		// NHL: no league prior on any type, so the difference is the type term.
		const base = markets.find(
			(m) => m.conditionId === cid(23),
		) as MarketRankInput;
		const ml = { ...base, conditionId: cid(201) };
		const total = { ...base, conditionId: cid(202), marketType: "totals" };
		const spread = { ...base, conditionId: cid(203), marketType: "SPREADS " };
		const other = {
			...base,
			conditionId: cid(204),
			marketType: "map_handicap",
		};
		const score = (m: MarketRankInput) => scoreMarket(m, NOW).score;
		expect(score(total)).toBe(score(ml));
		expect(score(spread)).toBe(score(ml));
		expect(score(other)).toBe(score(ml));

		// A 1c moneyline wall vs a 4c spread book: microstructure decides.
		const one = { ...request, liveSlots: 1, paperSlots: 0 };
		const wideSpread = { ...spread, bestBid: 0.47, bestAsk: 0.51 };
		expect(score(wideSpread)).toBeGreaterThan(score(ml));
		expect(rankMarkets({ ...one, markets: [ml, wideSpread] }).live).toEqual([
			cid(203),
		]);
		// No moneyline: line markets still admit and fill the slate.
		expect(
			rankMarkets({ ...request, liveSlots: 2, markets: [total, spread] }).live,
		).toHaveLength(2);
		expect(isMarketAdmissibleForV1(spread, NOW)).toBe(true);
	});

	it("scores 3-5c spreads above 1c tight books and extreme >8c/unknown spreads, and lets 3c CBB totals beat 1c $500k NBA walls", () => {
		const base: MarketRankInput = {
			conditionId: cid(1),
			eventSlug: "nba-a",
			sport: "nba",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 10_000,
			bestBid: 0.48,
			bestAsk: 0.49, // 1c spread (-2.0 penalty)
			liquidityUsd: 10_000,
			startedAtMs: NOW,
		};
		const r = rankMarkets({
			markets: [
				{ ...base, conditionId: cid(5), bestBid: null },
				{ ...base, conditionId: cid(4), bestBid: 0.45, bestAsk: 0.54 }, // 9c (held only)
				{ ...base, conditionId: cid(3), bestBid: 0.46, bestAsk: 0.53 }, // 7c (+0.75)
				{ ...base, conditionId: cid(2), bestBid: 0.48, bestAsk: 0.52 }, // 4c (+2.75)
				base, // 1c (-2.0)
			],
			nowMs: NOW,
			liveSlots: 5,
			paperSlots: 0,
			held: [{ conditionId: cid(4) }, { conditionId: cid(5) }],
		});
		expect(r.ranked.map((m) => m.conditionId)).toEqual(
			[2, 3, 4, 1, 5].map(cid),
		);
		expect(r.ranked.map((m) => m.spreadCents)).toEqual([4, 7, 9, 1, null]);
		expect(r.admit).toEqual([2, 3, 1].map(cid));

		// Live 23:34Z prod check: $8k 3c balanced CBB total beats $500k 1c NBA spread & ML;
		// mid=0.50 beats mid=0.22; higher turnover beats stagnant wall; NaN/crossed held stays finite.
		const cbbTotal3c: MarketRankInput = {
			conditionId: cid(10),
			eventSlug: "cbb-dart-templ-2026-12-16",
			sport: "cbb",
			marketType: "totals",
			negRisk: false,
			volumeUsd: 25_000,
			bestBid: 0.48,
			bestAsk: 0.51, // 3c mid=0.495
			liquidityUsd: 8_300,
			startedAtMs: NOW,
		};
		const nbaWall1c: MarketRankInput = {
			conditionId: cid(11),
			eventSlug: "nba-lac-cha-2026-12-16",
			sport: "nba",
			marketType: "spreads",
			negRisk: false,
			volumeUsd: 150_000,
			bestBid: 0.49,
			bestAsk: 0.5, // 1c wall
			liquidityUsd: 500_000,
			startedAtMs: NOW,
		};
		expect(scoreMarket(cbbTotal3c, NOW).score).toBeGreaterThan(
			scoreMarket(nbaWall1c, NOW).score,
		);
		expect(
			scoreMarket({ ...cbbTotal3c, bestBid: 0.49, bestAsk: 0.52 }, NOW).score,
		).toBeGreaterThan(
			scoreMarket({ ...cbbTotal3c, bestBid: 0.21, bestAsk: 0.24 }, NOW).score,
		);
		expect(
			scoreMarket(
				{ ...cbbTotal3c, volumeUsd: 60_000, liquidityUsd: 8_000 },
				NOW,
			).score,
		).toBeGreaterThan(
			scoreMarket(
				{ ...cbbTotal3c, volumeUsd: 5_000, liquidityUsd: 40_000 },
				NOW,
			).score,
		);
		expect(
			Number.isFinite(
				scoreMarket(
					{
						...cbbTotal3c,
						bestBid: -0.1,
						bestAsk: 1.2,
						liquidityUsd: Number.NaN,
						volumeUsd: -5,
					},
					NOW,
				).score,
			),
		).toBe(true);
	});

	it("lets 3c-5c non-soccer books beat 1c soccer at equal depth, clamps bounded priors to [-1, 1], and keeps NaN prior config finite", () => {
		const equalDepthBase: MarketRankInput = {
			conditionId: cid(1),
			eventSlug: "table-tennis-a-b-2026-12-16",
			sport: "table-tennis",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 50_000,
			bestBid: 0.49,
			bestAsk: 0.5,
			liquidityUsd: 30_000,
			startedAtMs: NOW,
		};
		const soccer1c = scoreMarket(
			{
				...equalDepthBase,
				conditionId: cid(1),
				eventSlug: "epl-ars-che-2026-12-16",
				sport: "soccer",
			},
			NOW,
		);
		const tt3c = scoreMarket(
			{ ...equalDepthBase, conditionId: cid(2), bestBid: 0.48, bestAsk: 0.51 },
			NOW,
		);
		const tt4c = scoreMarket(
			{ ...equalDepthBase, conditionId: cid(3), bestBid: 0.48, bestAsk: 0.52 },
			NOW,
		);
		const tt5c = scoreMarket(
			{ ...equalDepthBase, conditionId: cid(4), bestBid: 0.47, bestAsk: 0.52 },
			NOW,
		);
		const cbb3c = scoreMarket(
			{
				...equalDepthBase,
				conditionId: cid(5),
				eventSlug: "cbb-a-b-2026-12-16",
				sport: "cbb",
				marketType: "spreads",
				bestBid: 0.48,
				bestAsk: 0.51,
			},
			NOW,
		);
		const soccer4c = scoreMarket(
			{
				...equalDepthBase,
				conditionId: cid(6),
				eventSlug: "epl-ars-che-2026-12-16",
				sport: "soccer",
				bestBid: 0.48,
				bestAsk: 0.52,
			},
			NOW,
		);
		expect(tt3c.score).toBeGreaterThan(soccer1c.score);
		expect(tt4c.score).toBeGreaterThan(soccer1c.score);
		expect(tt5c.score).toBeGreaterThan(soccer1c.score);
		expect(cbb3c.score).toBeGreaterThan(soccer1c.score);
		// Equal 4c depth: soccer retains gentle <= 1.0 tiebreak and keeps raw priorCents.
		expect(soccer4c.priorCents).toBe(6.43);
		expect(soccer4c.score - tt4c.score).toBeGreaterThan(0);
		expect(soccer4c.score - tt4c.score).toBeLessThanOrEqual(1);

		// Symmetric [-cap, +cap] clamping and non-finite safety on prior config knobs.
		const cappedConfig = {
			...MARKET_RANKER_CONFIG,
			leaguePriorCents: {
				"soccer:moneyline": 50,
				"nba:moneyline": -50,
			},
			priorWeight: 0.5,
			maxPriorScoreAbs: 1,
		};
		const neutral = scoreMarket(
			{
				...equalDepthBase,
				eventSlug: "epl-a-b",
				sport: "soccer",
				bestBid: 0.48,
				bestAsk: 0.52,
			},
			NOW,
			{ ...cappedConfig, leaguePriorCents: {} },
		);
		const posCapped = scoreMarket(
			{
				...equalDepthBase,
				eventSlug: "epl-a-b",
				sport: "soccer",
				bestBid: 0.48,
				bestAsk: 0.52,
			},
			NOW,
			cappedConfig,
		);
		const negCapped = scoreMarket(
			{
				...equalDepthBase,
				eventSlug: "nba-a-b",
				sport: "nba",
				bestBid: 0.48,
				bestAsk: 0.52,
			},
			NOW,
			cappedConfig,
		);
		expect(posCapped.score - neutral.score).toBeCloseTo(1, 5);
		expect(negCapped.score - neutral.score).toBeCloseTo(-1, 5);

		for (const badConfig of [
			{ ...MARKET_RANKER_CONFIG, priorWeight: Number.NaN },
			{ ...MARKET_RANKER_CONFIG, priorWeight: Number.POSITIVE_INFINITY },
			{ ...MARKET_RANKER_CONFIG, maxPriorScoreAbs: Number.NaN },
			{ ...MARKET_RANKER_CONFIG, maxPriorScoreAbs: 0 },
			{ ...MARKET_RANKER_CONFIG, unmeasuredPriorCents: Number.NaN },
		]) {
			const res = scoreMarket(equalDepthBase, NOW, badConfig);
			expect(Number.isFinite(res.score)).toBe(true);
		}
	});

	it("enforces uniform v1 microstructure floors ($3k liquidity, $5k live volume, <=8c spread, <=75m clock, 0.20..0.80 mid) and optional config overrides", () => {
		const valid: MarketRankInput = {
			conditionId: cid(1),
			eventSlug: "epl-ars-che-2026-12-15",
			sport: "soccer",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 5_000,
			bestBid: 0.46,
			bestAsk: 0.54, // 8c boundary passes
			liquidityUsd: 3_000,
			startedAtMs: NOW - 75 * 60_000, // 75m boundary passes
		};
		const cases: MarketRankInput[] = [
			valid,
			{ ...valid, conditionId: cid(2), liquidityUsd: 2_999 },
			{ ...valid, conditionId: cid(3), liquidityUsd: null },
			{ ...valid, conditionId: cid(4), volumeUsd: 4_999 },
			{ ...valid, conditionId: cid(5), volumeUsd: null },
			{ ...valid, conditionId: cid(6), bestBid: 0.45, bestAsk: 0.54 }, // 9c spread rejected
			{ ...valid, conditionId: cid(7), bestBid: null },
			{ ...valid, conditionId: cid(8), startedAtMs: NOW - 76 * 60_000 }, // >75m rejected
			{ ...valid, conditionId: cid(9), bestBid: 0.17, bestAsk: 0.19 }, // mid 0.18 < 0.20 rejected
			{ ...valid, conditionId: cid(10), bestBid: 0.89, bestAsk: 0.91 }, // mid 0.90 > 0.80 rejected
			// Previously hardcoded-blocked sports & slugs admit uniformly >= $3k
			{
				...valid,
				conditionId: cid(11),
				eventSlug: "isp-ker-pun-2026-12-15",
				liquidityUsd: 50_000,
			},
			{
				...valid,
				conditionId: cid(12),
				eventSlug: "ukr1-obo-epi-2026-12-15",
				liquidityUsd: 50_000,
			},
			{
				...valid,
				conditionId: cid(13),
				sport: "AHL",
				eventSlug: "ahl-ham-abb",
				liquidityUsd: 50_000,
			},
			{
				...valid,
				conditionId: cid(14),
				sport: "setkameua",
				eventSlug: "setkameua-a-b",
				liquidityUsd: 50_000,
			},
			{
				...valid,
				conditionId: cid(15),
				sport: "dota2",
				eventSlug: "dota2-a-b",
				liquidityUsd: 50_000,
			},
			// Previously hardcoded-blocked pairs admit uniformly >= $3k
			{
				...valid,
				conditionId: cid(16),
				sport: "nba",
				eventSlug: "nba-g1",
				marketType: "totals",
				liquidityUsd: 50_000,
			},
			{
				...valid,
				conditionId: cid(17),
				sport: "cfb",
				eventSlug: "cfb-g1",
				marketType: "spreads",
				liquidityUsd: 50_000,
			},
			{
				...valid,
				conditionId: cid(18),
				sport: "nhl",
				eventSlug: "nhl-g1",
				marketType: "spreads",
				liquidityUsd: 50_000,
			},
			// Other non-soccer sports share the exact same $3k floor (and fail only below $3k)
			{
				...valid,
				conditionId: cid(19),
				sport: "cricbbl",
				eventSlug: "cricbbl-g1",
				liquidityUsd: 50_000,
			},
			{
				...valid,
				conditionId: cid(20),
				sport: "nhl",
				eventSlug: "nhl-g2",
				liquidityUsd: 3_000,
			},
			{
				...valid,
				conditionId: cid(21),
				sport: "nhl",
				eventSlug: "nhl-g3",
				liquidityUsd: 5_000,
			},
			{
				...valid,
				conditionId: cid(22),
				sport: "cbb",
				eventSlug: "cbb-g1",
				liquidityUsd: 5_000,
			},
			{
				...valid,
				conditionId: cid(23),
				sport: "cricbbl",
				eventSlug: "cricbbl-g2",
				liquidityUsd: 2_999,
			},
			// Empty sport or marketType never passes admission
			{ ...valid, conditionId: cid(24), sport: "   " },
			{ ...valid, conditionId: cid(25), marketType: "" },
		];
		const res = rankMarkets({
			markets: cases,
			nowMs: NOW,
			liveSlots: 20,
			paperSlots: 10,
			held: [],
		});
		expect(new Set(res.admit)).toEqual(
			new Set([1, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22].map(cid)),
		);
		for (const rejectedId of [2, 3, 4, 5, 6, 7, 8, 9, 10, 23, 24, 25].map(
			cid,
		)) {
			expect(res.admit).not.toContain(rejectedId);
		}

		// Optional config blocklists/tiers still enforce overrides when explicitly supplied
		const overriddenConfig = {
			...MARKET_RANKER_CONFIG,
			blockedSports: ["dota2", "isp"],
			blockedMarketPairs: ["nba:totals"],
			coreAllowedMarketPairs: ["soccer:moneyline"],
			minMajorFallbackLiquidityUsd: 5_000,
		};
		expect(
			isMarketAdmissibleForV1(
				cases[10] as MarketRankInput,
				NOW,
				overriddenConfig,
			),
		).toBe(false); // isp- slug override blocked
		expect(
			isMarketAdmissibleForV1(
				cases[14] as MarketRankInput,
				NOW,
				overriddenConfig,
			),
		).toBe(false); // dota2 override blocked
		expect(
			isMarketAdmissibleForV1(
				cases[15] as MarketRankInput,
				NOW,
				overriddenConfig,
			),
		).toBe(false); // nba:totals override blocked
		expect(
			isMarketAdmissibleForV1(
				cases[19] as MarketRankInput,
				NOW,
				overriddenConfig,
			),
		).toBe(false); // $3k fallback fails explicit $5k fallback override
		expect(isMarketAdmissibleForV1(valid, NOW, overriddenConfig)).toBe(true); // core pair still admits at $3k
		expect(
			isMarketAdmissibleForV1(valid, NOW, {
				...MARKET_RANKER_CONFIG,
				minLiquidityUsd: 10_000,
			}),
		).toBe(false); // empty coreAllowedMarketPairs reads uniform minLiquidityUsd
	});

	it("skips minVolumeUsd in admissionStage=pre_start while keeping $3k liquidity, spread, and odds gates across all sports (bug.5163, task.1791071115)", () => {
		const cbbLowVol: MarketRankInput = {
			conditionId: cid(1),
			eventSlug: "cbb-lowvol-2026-12-16",
			sport: "cbb",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 55,
			bestBid: 0.48,
			bestAsk: 0.5,
			liquidityUsd: 68_000,
			startedAtMs: NOW + 15 * 60_000,
		};
		const nbaZeroVol: MarketRankInput = {
			...cbbLowVol,
			conditionId: cid(2),
			eventSlug: "nba-uta-chi-2026-12-16",
			sport: "nba",
			volumeUsd: null,
			liquidityUsd: 115_000,
		};
		const thinBelowFloor: MarketRankInput = {
			...cbbLowVol,
			conditionId: cid(3),
			liquidityUsd: 2_999,
		};
		const dota2LowVol: MarketRankInput = {
			...cbbLowVol,
			conditionId: cid(4),
			sport: "dota2",
			eventSlug: "dota2-a-b",
			liquidityUsd: 500_000,
		};
		// Live mode requires >= $5,000 volume; pre_start admits high-liquidity pre-tip games across sports uniformly.
		expect(isMarketAdmissibleForV1(cbbLowVol, NOW)).toBe(false);
		expect(
			isMarketAdmissibleForV1(
				cbbLowVol,
				NOW,
				MARKET_RANKER_CONFIG,
				"pre_start",
			),
		).toBe(true);
		expect(
			isMarketAdmissibleForV1(
				nbaZeroVol,
				NOW,
				MARKET_RANKER_CONFIG,
				"pre_start",
			),
		).toBe(true);
		expect(
			isMarketAdmissibleForV1(
				thinBelowFloor,
				NOW,
				MARKET_RANKER_CONFIG,
				"pre_start",
			),
		).toBe(false);
		expect(
			isMarketAdmissibleForV1(
				dota2LowVol,
				NOW,
				MARKET_RANKER_CONFIG,
				"pre_start",
			),
		).toBe(true);

		const preStart = rankMarkets({
			markets: [cbbLowVol, nbaZeroVol, thinBelowFloor, dota2LowVol],
			nowMs: NOW,
			liveSlots: 5,
			paperSlots: 0,
			held: [],
			admissionStage: "pre_start",
		});
		expect(new Set(preStart.admit)).toEqual(new Set([cid(1), cid(2), cid(4)]));
	});

	it("never allows excluded high-score non-held markets to displace held markets", () => {
		const heldValid: MarketRankInput = {
			conditionId: cid(1),
			eventSlug: "nba-held-2026-12-15",
			sport: "nba",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 10_000,
			bestBid: 0.14, // drifted out of core odds post-entry, thin now
			bestAsk: 0.24,
			liquidityUsd: 800,
			startedAtMs: NOW - 100 * 60_000,
		};
		const excludedDistractors: MarketRankInput[] = [
			// 9c spread (> 8c admission gate)
			{
				conditionId: cid(10),
				eventSlug: "epl-wide-2026-12-15",
				sport: "soccer",
				marketType: "moneyline",
				negRisk: false,
				volumeUsd: 5_000_000,
				bestBid: 0.45,
				bestAsk: 0.54,
				liquidityUsd: 500_000,
				startedAtMs: NOW - 10 * 60_000,
			},
			// 80m elapsed (> 75m admission gate)
			{
				conditionId: cid(11),
				eventSlug: "epl-late-2026-12-15",
				sport: "soccer",
				marketType: "moneyline",
				negRisk: false,
				volumeUsd: 5_000_000,
				bestBid: 0.48,
				bestAsk: 0.51,
				liquidityUsd: 500_000,
				startedAtMs: NOW - 80 * 60_000,
			},
			// $2,999 liquidity (< $3k admission gate)
			{
				conditionId: cid(12),
				eventSlug: "nba-thin-2026-12-15",
				sport: "nba",
				marketType: "moneyline",
				negRisk: false,
				volumeUsd: 5_000_000,
				bestBid: 0.48,
				bestAsk: 0.51,
				liquidityUsd: 2_999,
				startedAtMs: NOW - 10 * 60_000,
			},
			// Extreme 0.87 mid (> 0.80 admission gate)
			{
				conditionId: cid(13),
				eventSlug: "cbb-extreme-2026-12-15",
				sport: "cbb",
				marketType: "moneyline",
				negRisk: false,
				volumeUsd: 5_000_000,
				bestBid: 0.85,
				bestAsk: 0.89,
				liquidityUsd: 500_000,
				startedAtMs: NOW - 10 * 60_000,
			},
			// $4,999 live volume (< $5k admission gate)
			{
				conditionId: cid(14),
				eventSlug: "nhl-lowvol-2026-12-15",
				sport: "nhl",
				marketType: "moneyline",
				negRisk: false,
				volumeUsd: 4_999,
				bestBid: 0.48,
				bestAsk: 0.51,
				liquidityUsd: 500_000,
				startedAtMs: NOW - 10 * 60_000,
			},
			// Additional >X+5 distractors (9 total > rank 6 cutoff): wide spread, late clock, empty sport/type
			{
				conditionId: cid(15),
				eventSlug: "nba-wide-2026-12-15",
				sport: "nba",
				marketType: "moneyline",
				negRisk: false,
				volumeUsd: 5_000_000,
				bestBid: 0.45,
				bestAsk: 0.54,
				liquidityUsd: 500_000,
				startedAtMs: NOW - 10 * 60_000,
			},
			{
				conditionId: cid(16),
				eventSlug: "cbb-late-2026-12-15",
				sport: "cbb",
				marketType: "moneyline",
				negRisk: false,
				volumeUsd: 5_000_000,
				bestBid: 0.48,
				bestAsk: 0.51,
				liquidityUsd: 500_000,
				startedAtMs: NOW - 80 * 60_000,
			},
			{
				conditionId: cid(17),
				eventSlug: "unknown-sport-2026-12-15",
				sport: "   ",
				marketType: "moneyline",
				negRisk: false,
				volumeUsd: 5_000_000,
				bestBid: 0.48,
				bestAsk: 0.51,
				liquidityUsd: 500_000,
				startedAtMs: NOW - 10 * 60_000,
			},
			{
				conditionId: cid(18),
				eventSlug: "unknown-type-2026-12-15",
				sport: "soccer",
				marketType: "",
				negRisk: false,
				volumeUsd: 5_000_000,
				bestBid: 0.48,
				bestAsk: 0.51,
				liquidityUsd: 500_000,
				startedAtMs: NOW - 10 * 60_000,
			},
		];
		const res = rankMarkets({
			markets: [heldValid, ...excludedDistractors],
			nowMs: NOW,
			liveSlots: 1,
			paperSlots: 3,
			held: [{ conditionId: cid(1) }],
		});
		expect(res.keep).toEqual([{ conditionId: cid(1), rank: 1 }]);
		expect(res.admit).toEqual([]);
		expect(res.paper).toEqual([]);
	});

	it("handles IEEE-754 mid/spread/clock boundaries, multi-hyphen slugs, case-insensitive scoring, and NaN/duplicate held determinism", () => {
		const base: MarketRankInput = {
			conditionId: cid(1),
			eventSlug: "epl-a-b-2026-12-15",
			sport: "soccer",
			marketType: "moneyline",
			negRisk: false,
			volumeUsd: 5_000,
			bestBid: 0.48,
			bestAsk: 0.52,
			liquidityUsd: 3_000,
			startedAtMs: NOW - 75 * 60_000,
		};
		const boundaryCases: MarketRankInput[] = [
			// Exact 0.20 / 0.80 midpoints with IEEE-754 binary float residue (4c spread)
			{ ...base, conditionId: cid(1), bestBid: 0.18, bestAsk: 0.22 },
			{ ...base, conditionId: cid(2), bestBid: 0.78, bestAsk: 0.82 },
			// Just outside mid bounds (0.195, 0.805) -> rejected
			{ ...base, conditionId: cid(3), bestBid: 0.175, bestAsk: 0.215 },
			{ ...base, conditionId: cid(4), bestBid: 0.785, bestAsk: 0.825 },
			// Unrounded 8.004c spread (rounds to 8.00) -> rejected by raw spread check
			{ ...base, conditionId: cid(5), bestBid: 0.46, bestAsk: 0.54004 },
			// Elapsed 75m + 1ms -> rejected; pre-game startedAtMs > nowMs -> admitted
			{ ...base, conditionId: cid(6), startedAtMs: NOW - 75 * 60_000 - 1 },
			{ ...base, conditionId: cid(7), startedAtMs: NOW + 10 * 60_000 },
			// Multi-hyphen slug & soccer:totals share uniform $3k admission
			{
				...base,
				conditionId: cid(8),
				eventSlug: "table-tennis-a-b-2026-12-15",
			},
			{ ...base, conditionId: cid(9), marketType: "totals" },
			// Uppercase sport + nba:spreads + nfl/mlb moneylines share uniform admission
			{
				...base,
				conditionId: cid(10),
				sport: "NBA",
				eventSlug: "nba-a-b",
				marketType: "Spreads",
			},
			{
				...base,
				conditionId: cid(11),
				sport: "nfl",
				eventSlug: "nfl-a-b",
				liquidityUsd: 10_000,
			},
			{
				...base,
				conditionId: cid(12),
				sport: "mlb",
				eventSlug: "mlb-a-b",
				liquidityUsd: 10_000,
			},
			// Non-finite values never pass admission
			{ ...base, conditionId: cid(13), liquidityUsd: Number.NaN },
			{ ...base, conditionId: cid(14), volumeUsd: Number.POSITIVE_INFINITY },
			{ ...base, conditionId: cid(15), bestBid: 0, bestAsk: 0.04 },
		];
		const out = rankMarkets({
			markets: boundaryCases,
			nowMs: NOW,
			liveSlots: 10,
			paperSlots: 10,
			held: [],
		});
		expect(new Set(out.admit)).toEqual(
			new Set([
				cid(1),
				cid(2),
				cid(7),
				cid(8),
				cid(9),
				cid(10),
				cid(11),
				cid(12),
			]),
		);
		const nbaRow = out.ranked.find((m) => m.conditionId === cid(10));
		expect(nbaRow?.priorCents).toBe(0.38);

		// NaN liveSlots/paperSlots/startedAtMs and duplicate held entries stay finite and deterministic
		const highVolumeFiller = Array.from({ length: 6 }, (_, idx) => ({
			...base,
			conditionId: cid(50 + idx),
			volumeUsd: 500_000,
			liquidityUsd: 100_000,
		}));
		const dupA = rankMarkets({
			markets: [
				base,
				...highVolumeFiller,
				{ ...base, conditionId: cid(99), startedAtMs: Number.NaN },
			],
			nowMs: NOW,
			liveSlots: Number.NaN,
			paperSlots: -2,
			held: [
				{ conditionId: cid(99) },
				{ conditionId: cid(99) },
				{ conditionId: cid(1) },
			],
		});
		const dupB = rankMarkets({
			markets: [
				{ ...base, conditionId: cid(99), startedAtMs: Number.NaN },
				...[...highVolumeFiller].reverse(),
				base,
			],
			nowMs: NOW,
			liveSlots: Number.NaN,
			paperSlots: -2,
			held: [
				{ conditionId: cid(1) },
				{ conditionId: cid(99) },
				{ conditionId: cid(99) },
			],
		});
		expect(JSON.stringify(dupA)).toBe(JSON.stringify(dupB));
		expect(dupA.ranked.every((m) => Number.isFinite(m.score))).toBe(true);
		expect(dupA.keep).toEqual([
			{ conditionId: cid(1), rank: 7 },
			{ conditionId: cid(99), rank: 8 },
		]);
	});
});

function normalizeMockMarket(
	market: MarketMakerGameMarket,
	nowMs: number,
): MarketMakerGameMarket {
	const requiresLivePeriod =
		market.requiresLivePeriod ??
		market.sportTag?.trim().toLowerCase() === "soccer";
	const normalized = classifyGammaMarketLifecycle({
		closed: market.closed,
		ended: market.state?.ended,
		period: market.state?.period,
		startedAt: market.state?.startedAt,
		requiresLivePeriod,
		nowMs,
	});
	return {
		...market,
		lifecyclePhase: normalized.lifecyclePhase,
		requiresLivePeriod: normalized.requiresLivePeriod,
		openingLive: normalized.openingLive,
	};
}

/** Prepare explicit NS witnesses while keeping the live ranking fixture independent. */
function entryFixture(
	markets: readonly MarketMakerGameMarket[],
	clock: { ms: number },
) {
	const tokens = [
		{ tokenId: "1", outcome: "A" },
		{ tokenId: "2", outcome: "B" },
	];
	const witnesses = new Map(
		markets.map((market) => [
			market.conditionId,
			normalizeMockMarket(
				{
					...market,
					eventId: `event-${market.conditionId}`,
					endDate: new Date(NOW + 7_200_000).toISOString(),
					tokens,
					state: {
						...market.state,
						teams: [],
						period: "NS",
						ended: false,
						score: null,
						startedAt: new Date(NOW + 120_000).toISOString(),
						finishedAt: null,
						sport: "soccer",
					},
				},
				clock.ms,
			),
		]),
	);
	const callbacks = new Map<string, () => void>();
	const createFeed: Parameters<typeof startMarketMakerLane>[0]["createFeed"] = (
		assignment,
	) => {
		const market = witnesses.get(assignment.conditionId);
		if (!market) throw new Error("missing entry market fixture");
		return {
			current: () => ({
				conditionId: assignment.conditionId,
				tokens: tokens.map((token) => ({
					...token,
					book: {
						bestBid: 0.48,
						bestAsk: 0.49,
						bestBidShares: 100,
						bestAskShares: 100,
						observedAtMs: clock.ms,
					},
					metadata: {
						tickSize: 0.01,
						minOrderShares: 5,
						minOrderUsdc: 1,
						feeRateBps: 0,
						negRisk: false,
						acceptingOrders: true,
						observedAtMs: clock.ms,
					},
				})),
				game: {
					startedAtMs: NOW + 120_000,
					ended: false,
					period: market.state.period,
					observedAtMs: clock.ms,
				},
			}),
			gameObservation: () => ({
				market: normalizeMockMarket(market, clock.ms),
				observedAtMs: clock.ms,
			}),
			subscribe: () => () => {},
			subscribeGame: (callback) => {
				callbacks.set(assignment.conditionId, callback);
				return () => callbacks.delete(assignment.conditionId);
			},
			stop() {},
			refresh: async () => {},
			bookQuality: () => ({}),
		};
	};
	return {
		tokens,
		witnesses,
		createFeed,
		transition(id: string) {
			const market = witnesses.get(id);
			if (!market) throw new Error("missing witness");
			market.state.period = "1H";
			callbacks.get(id)?.();
		},
	};
}

describe("ranked_universe lane selector", () => {
	it("admits the top X, logs one rank line per re-rank, never releases by rank, and lets an idle unranked holder yield to a newcomer (bug.5202)", async () => {
		const timers: Array<() => void> = [];
		const started: string[] = [];
		const stopped: string[] = [];
		const idle = new Set<string>();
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
		const clock = { ms: NOW };
		const live = fixture30();
		const entry = entryFixture(live.slice(0, 10), clock);
		let listed = live.map(
			(market) => entry.witnesses.get(market.conditionId) ?? market,
		);
		const lane = startMarketMakerLane({
			lane: {
				lane: "candidate-a",
				billingAccountId: "acct",
				createdByUserId: "user",
				venue: "live",
				market: { kind: "ranked_universe", liveSlots: 3, paperSlots: 2 },
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 6 },
				maxMarkets: 20,
			},
			plannerDigest: "digest-1",
			listGameMarkets: async () => listed,
			listUniverse: async () => ({
				markets: listed,
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			readConditionTokens: async () => entry.tokens,
			createFeed: entry.createFeed,
			captureExecution: () => () => true,
			startJob: (assignment) => {
				started.push(assignment.conditionId);
				const id = assignment.conditionId;
				return {
					state: () => (idle.has(id) ? "ready" : "resting"),
					holdings: () => ({
						state: idle.has(id) ? "ready" : "resting",
						ownedOrders: idle.has(id) ? 0 : 2,
						placingOrders: 0,
						unsettledOrders: 0,
						recentFills: 0,
						lastDecision: idle.has(id)
							? { quoting: false, reason: "extreme_odds" }
							: { quoting: true, reason: "quoted" },
						inventory: { shares: 0, openOrders: 0, unreconciledFills: 0 },
					}),
					stop: async () => {
						stopped.push(assignment.conditionId);
					},
				};
			},
			logger: capture,
			now: () => clock.ms,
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
			lines.filter(
				(l) =>
					l.event === "poly.market_maker.rank" &&
					l.ranker_version === "market-ranker/v1.2",
			);
		await lane.setExecution(true);
		await settle();
		clock.ms += 1_000;
		for (const n of [6, 10, 9]) entry.transition(cid(n));
		listed = live;
		lines.length = 0;
		await run();
		expect(started).toEqual([6, 10, 9].map(cid));
		expect(rankLines()).toHaveLength(1);
		expect(rankLines()[0]).toMatchObject({
			ranker_version: "market-ranker/v1.2",
			planner_digest: "digest-1",
			x: 3,
			y: 2,
			eligible: 23,
			excluded_count: 7,
			excluded_by_reason: expect.objectContaining({ soccer_draw: 1 }),
			paper: [5, 8].map(cid),
		});
		const chosen = rankLines()[0]?.chosen as Array<Record<string, unknown>>;
		expect(chosen[0]).toMatchObject({
			condition_id: cid(6),
			held: true,
			rank: 1,
			sport: "soccer",
			market_type: "moneyline",
			prior_cents: 6.43,
			neg_risk: true,
		});
		expect(rankLines()[0]?.excluded_head).toHaveLength(5);

		expect(rankLines()[0]).not.toHaveProperty("hysteresis");
		expect(rankLines()[0]).not.toHaveProperty("released");

		// Soccer game 6 drops out of the list: rank never frees its slot.
		listed = listed.filter((g) => g.conditionId !== cid(6));
		await run();
		await run();
		await run();
		expect(stopped).toEqual([]);
		expect(rankLines()).toHaveLength(4);
		// Once it owns nothing and refuses, it is the worst (unranked) idle
		// holder: the newly live game 5 takes its slot in the same turn.
		idle.add(cid(6));
		idle.add(cid(9));
		entry.transition(cid(5));
		expect(started).toEqual([6, 10, 9, 5].map(cid));
		expect(lines).toContainEqual(
			expect.objectContaining({
				phase: "entry_transition",
				condition_id: cid(5),
			}),
		);
		await settle();
		expect(stopped).toEqual([cid(6)]);
		expect(lines).toContainEqual(
			expect.objectContaining({
				phase: "market_released",
				reason: "slot_yield",
				condition_id: cid(6),
				rank: null,
				last_decision_reason: "extreme_odds",
				for_condition_id: cid(5),
			}),
		);
		await lane.stop();
	});

	it("keeps active sessions when un-enterable already-started markets outrank them, and keeps one that drops out of the universe (bug.5155, bug.5202)", async () => {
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
		const clock = { ms: NOW };
		const live = fixture30();
		const targetIds = [19, 20, 21, 22].map(cid);
		const entry = entryFixture(
			live.filter((m) => targetIds.includes(m.conditionId)),
			clock,
		);
		for (const witness of entry.witnesses.values()) {
			witness.state.startedAt = new Date(NOW + 500).toISOString();
		}
		let truncated = false;
		let listed = live.map(
			(market) => entry.witnesses.get(market.conditionId) ?? market,
		);
		const lane = startMarketMakerLane({
			lane: {
				lane: "production:r6",
				billingAccountId: "acct",
				createdByUserId: "user",
				venue: "live",
				market: { kind: "ranked_universe", liveSlots: 8, paperSlots: 0 },
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 8 },
				maxMarkets: 8,
			},
			listUniverse: async () => ({
				markets: listed,
				truncatedByType: truncated ? { "all:totals": 2_500 } : {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => {
				throw new Error("ranked selector reads listUniverse");
			},
			readConditionTokens: async () => entry.tokens,
			createFeed: entry.createFeed,
			captureExecution: () => () => true,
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
			now: () => clock.ms,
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
		await lane.setExecution(true);
		await settle();
		clock.ms += 1_000;
		for (const id of targetIds) entry.transition(id);
		listed = live;
		lines.length = 0;
		for (let i = 0; i < 4; i++) await run();
		expect(started).toEqual(targetIds);
		expect(stopped).toEqual([]);
		const rankLines = lines.filter(
			(l) =>
				l.event === "poly.market_maker.rank" &&
				l.ranker_version === "market-ranker/v1.2",
		);
		expect(rankLines).toHaveLength(4);
		expect(rankLines.at(-1)).toMatchObject({
			active_markets: 4,
			chosen: expect.arrayContaining(
				targetIds.map((condition_id) =>
					expect.objectContaining({ condition_id, held: true }),
				),
			),
		});

		// Missing a held session during a truncated scan releases nothing.
		truncated = true;
		listed = live.filter((g) => g.conditionId !== cid(22));
		await run();
		expect(stopped).toEqual([]);
		expect(
			lines
				.filter(
					(l) =>
						l.event === "poly.market_maker.rank" &&
						l.ranker_version === "market-ranker/v1.2",
				)
				.at(-1),
		).toMatchObject({ active_markets: 4 });
		truncated = false;

		// Removing a held session from the live universe never releases it by
		// rank; only its final or a slot yield (once idle) frees it.
		listed = listed.filter((g) => g.conditionId !== cid(22));
		await run();
		await run();
		await run();
		expect(stopped).toEqual([]);
		expect(lines.some((l) => l.phase === "market_released")).toBe(false);
		await lane.stop();
	});

	it("preserves single-slot held session when 20 un-enterable already-started games outrank it (bug.5155 maxMarkets=1)", async () => {
		const timers: Array<() => void> = [];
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
		const clock = { ms: NOW };
		const live = fixture30();
		const heldId = cid(22);
		const entry = entryFixture(
			live.filter((m) => m.conditionId === heldId),
			clock,
		);
		for (const witness of entry.witnesses.values()) {
			witness.state.startedAt = new Date(NOW + 500).toISOString();
		}
		let listed = live.map(
			(market) => entry.witnesses.get(market.conditionId) ?? market,
		);
		const lane = startMarketMakerLane({
			lane: {
				lane: "production:r9",
				billingAccountId: "acct",
				createdByUserId: "user",
				venue: "live",
				market: { kind: "ranked_universe", liveSlots: 1, paperSlots: 0 },
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 1 },
				maxMarkets: 1,
			},
			listUniverse: async () => ({
				markets: listed,
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => {
				throw new Error("ranked selector reads listUniverse");
			},
			readConditionTokens: async () => entry.tokens,
			createFeed: entry.createFeed,
			captureExecution: () => () => true,
			startJob: () => ({
				state: () => "resting",
				stop: async () => {
					stopped.push(heldId);
				},
			}),
			logger: capture,
			now: () => clock.ms,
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
		await lane.setExecution(true);
		await settle();
		clock.ms += 1_000;
		entry.transition(heldId);
		listed = live;
		lines.length = 0;
		for (let i = 0; i < 4; i++) {
			timers.shift()?.();
			await settle();
		}
		expect(stopped).toEqual([]);
		expect(
			lines
				.filter(
					(l) =>
						l.event === "poly.market_maker.rank" &&
						l.ranker_version === "market-ranker/v1.2",
				)
				.at(-1),
		).toMatchObject({
			active_markets: 1,
			risk_stopped: false,
			risk_stop_reason: null,
		});
		await lane.stop();
	});
});

describe("GammaLiveGameClient.readSportsUniverse", () => {
	function row(id: string, event: string, type: string) {
		return {
			conditionId: id,
			slug: `${event}-${type}`,
			sportsMarketType: type,
			outcomes: '["A", "B"]',
			clobTokenIds: '["1", "2"]',
			acceptingOrders: true,
			closed: false,
			events: [{ id: 1, slug: event, startTime: STARTED, period: "2H" }],
		};
	}

	it("pages every list by keyset cursor until Gamma runs out (never by offset), reports a list that hits the bound, and carries the soccer tag to the event's other rows", async () => {
		const urls: URL[] = [];
		const fetchImpl = (async (input: string) => {
			const url = new URL(input);
			urls.push(url);
			const tag = url.searchParams.get("tag_id");
			const type = url.searchParams.get("sports_market_types");
			expect(url.pathname).toBe("/markets/keyset");
			expect(url.searchParams.get("offset")).toBeNull();
			const offset = Number(url.searchParams.get("after_cursor") ?? 0);
			let body: unknown[] = [];
			if (tag === GAMMA_SOCCER_TAG_ID && type === "moneyline" && offset === 0) {
				body = [row("0xs1", "epl-ars-che-2026-12-13", "moneyline")];
			} else if (tag === null && type === "totals" && offset === 0) {
				body = [
					row("0xs2", "epl-ars-che-2026-12-13", "totals"),
					row("0xn1", "nba-bos-nyk-2026-12-13", "totals"),
				];
			} else if (tag === null && type === "spreads") {
				// Never runs out: the safety bound stops it.
				body = Array.from({ length: 100 }, (_, i) =>
					row(`0xsp${offset + i}`, `nhl-g${offset + i}`, "spreads"),
				);
			}
			return new Response(
				JSON.stringify(
					new URL(input).pathname === "/markets/keyset"
						? {
								markets: body,
								next_cursor: body.length === 100 ? String(offset + 100) : null,
							}
						: body,
				),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;
		const read = await new GammaLiveGameClient({
			fetchImpl,
		}).readSportsUniverse({
			endDateMin: new Date(NOW - 1),
			endDateMax: new Date(NOW),
		});
		expect(read.truncatedByType).toEqual({
			"all:spreads": GAMMA_UNIVERSE_PAGE_CAP_ROWS,
		});
		expect(read.pageCapRows).toBe(6_000);
		const tags = Object.fromEntries(
			read.markets.map((m) => [m.conditionId, m.sportTag]),
		);
		expect(tags["0xs1"]).toBe("soccer");
		expect(tags["0xs2"]).toBe("soccer");
		expect(tags["0xn1"]).toBe("nba");
		expect(
			urls.filter(
				(u) =>
					u.searchParams.get("sports_market_types") === "spreads" &&
					u.searchParams.get("tag_id") === null,
			),
		).toHaveLength(60);
	});

	it("pads Band 1 endDateMax to now+12h, reads Band 2 +7d moneylines, deduplicates by conditionId with soccer precedence, and reports Band 2 truncation", async () => {
		const seen: Array<{
			tag: string | null;
			type: string | null;
			min: string | null;
			max: string | null;
		}> = [];
		const fetchImpl = (async (input: string) => {
			const url = new URL(input);
			const tag = url.searchParams.get("tag_id");
			const type = url.searchParams.get("sports_market_types");
			const min = url.searchParams.get("end_date_min");
			const max = url.searchParams.get("end_date_max");
			expect(url.pathname).toBe("/markets/keyset");
			expect(url.searchParams.get("offset")).toBeNull();
			const offset = Number(url.searchParams.get("after_cursor") ?? 0);
			if (offset === 0) seen.push({ tag, type, min, max });
			const isBand2 =
				min === new Date(NOW - 3_600_000 + 6 * 86_400_000).toISOString();
			let body: unknown[] = [];
			if (tag === GAMMA_SOCCER_TAG_ID && type === "moneyline" && offset === 0) {
				body = [row("0xshared-soc", "epl-a-b-2026-12-13", "moneyline")];
			} else if (
				tag === null &&
				type === "moneyline" &&
				!isBand2 &&
				offset === 0
			) {
				body = [
					row("0xshared-soc", "epl-a-b-2026-12-13", "moneyline"),
					row("0xband1-dota", "dota2-a-b-2026-12-13", "moneyline"),
				];
			} else if (tag === null && type === "moneyline" && isBand2) {
				if (offset === 0) {
					body = [
						row("0xband1-dota", "dota2-a-b-2026-12-13", "moneyline"),
						row("0xband2-itf", "itf-a-b-2026-12-13", "moneyline"),
						...Array.from({ length: 98 }, (_, i) =>
							row(`0xb2-${i}`, `atp-g${i}`, "moneyline"),
						),
					];
				} else {
					body = Array.from({ length: 100 }, (_, i) =>
						row(`0xb2-${offset + i}`, `atp-g${offset + i}`, "moneyline"),
					);
				}
			}
			return new Response(
				JSON.stringify(
					new URL(input).pathname === "/markets/keyset"
						? {
								markets: body,
								next_cursor: body.length === 100 ? String(offset + 100) : null,
							}
						: body,
				),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		const read = await new GammaLiveGameClient({
			fetchImpl,
			now: () => NOW,
		}).readSportsUniverse({
			endDateMin: new Date(NOW - 3_600_000),
			endDateMax: new Date(NOW + 4 * 3_600_000),
		});

		expect(seen).toContainEqual({
			tag: null,
			type: "moneyline",
			min: new Date(NOW - 3_600_000).toISOString(),
			max: new Date(NOW + 12 * 3_600_000).toISOString(),
		});
		expect(seen).toContainEqual({
			tag: null,
			type: "moneyline",
			min: new Date(NOW - 3_600_000 + 6 * 86_400_000).toISOString(),
			max: new Date(NOW + 4 * 3_600_000 + 7 * 86_400_000).toISOString(),
		});
		expect(read.truncatedByType).toEqual({
			"all:moneyline:buffer7d": GAMMA_UNIVERSE_PAGE_CAP_ROWS,
		});
		const byId = new Map(read.markets.map((m) => [m.conditionId, m]));
		expect(byId.get("0xshared-soc")?.sportTag).toBe("soccer");
		expect(byId.get("0xband1-dota")?.sportTag).toBe("dota2");
		expect(byId.get("0xband2-itf")?.sportTag).toBe("itf");
		expect(
			read.markets.filter((m) => m.conditionId === "0xband1-dota"),
		).toHaveLength(1);
	});
});

describe("ranked_universe lane idle reason and truncation", () => {
	it("reports truncation and keeps all previously admitted markets held", async () => {
		const started: string[] = [];
		const stopped: string[] = [];
		const timers: Array<() => void> = [];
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
		const clock = { ms: NOW };
		const live = [
			game(1, { sportTag: "soccer" }),
			game(2, { sportTag: "soccer" }),
		];
		const entry = entryFixture(live, clock);
		let truncated = false;
		let listed = [...entry.witnesses.values()];
		const lane = startMarketMakerLane({
			lane: {
				lane: "candidate-a",
				billingAccountId: "acct",
				createdByUserId: "user",
				venue: "live",
				market: { kind: "ranked_universe", liveSlots: 3, paperSlots: 0 },
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 3 },
				maxMarkets: 20,
			},
			listUniverse: async () => ({
				markets: listed,
				truncatedByType: truncated ? { "all:totals": 2_500 } : {},
				pageCapRows: 2_500,
			}),
			listGameMarkets: async () => {
				throw new Error("the ranked selector reads listUniverse");
			},
			readConditionTokens: async () => entry.tokens,
			createFeed: entry.createFeed,
			captureExecution: () => () => true,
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
			now: () => clock.ms,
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
		await lane.setExecution(true);
		await settle();
		clock.ms += 1_000;
		entry.transition(cid(2));
		entry.transition(cid(1));
		listed = live.map((market) =>
			normalizeMockMarket(
				{
					...market,
					eventId: `event-${market.conditionId}`,
					endDate: new Date(NOW + 7_200_000).toISOString(),
					tokens: entry.tokens,
					state: {
						...market.state,
						teams: [],
						period: "1H",
						ended: false,
						score: null,
						startedAt: new Date(NOW - 1_000).toISOString(),
						finishedAt: null,
						sport: "soccer",
					},
				},
				clock.ms,
			),
		);
		truncated = true;
		lines.length = 0;
		timers.shift()?.();
		await settle();
		const rank = lines.filter(
			(l) =>
				l.event === "poly.market_maker.rank" &&
				l.ranker_version === "market-ranker/v1.2",
		);
		expect(rank[0]).toMatchObject({
			truncated_by_type: { "all:totals": 2_500 },
			page_cap_rows: 2_500,
		});
		expect(started).toEqual([cid(2), cid(1)]);
		expect(stopped).toEqual([]);
		expect(lines).toContainEqual(
			expect.objectContaining({ phase: "entry_scan_incomplete" }),
		);
		await lane.stop();
	});
});

describe("early LIVE and soccer live periods in universe ranking (bug.5144)", () => {
	it("includes confirmed non-ended LIVE and soccer live markets before startedAt, while excluding ended=null early LIVE as pre_game", () => {
		const futureStart = new Date(NOW + 10 * 60_000).toISOString();
		const universe = buildMarketMakerUniverse(
			[
				game(1, {
					sportTag: "cricbbl",
					startedAt: futureStart,
					period: "Live",
					ended: false,
				}),
				game(2, {
					sportTag: "soccer",
					startedAt: futureStart,
					period: "1H",
					ended: false,
				}),
				game(3, {
					sportTag: "cricbbl",
					startedAt: futureStart,
					period: "Live",
					ended: null,
				}),
				game(4, {
					sportTag: "ncaab",
					startedAt: futureStart,
					period: "1H",
					ended: false,
				}),
			],
			NOW,
		);
		expect(universe.eligible.map((m) => m.conditionId)).toEqual([
			cid(1),
			cid(2),
		]);
		expect(universe.excluded).toEqual([
			expect.objectContaining({ conditionId: cid(3), reason: "pre_game" }),
			expect.objectContaining({ conditionId: cid(4), reason: "pre_game" }),
		]);
	});

	it("normalizes sportTag, requiresLivePeriod, lifecyclePhase, openingLive, and event.live gating inside Gamma adapter (bug.5163)", async () => {
		const row = (
			conditionId: string,
			slug: string,
			opts: {
				period?: string | null;
				ended?: boolean | null;
				live?: boolean | null;
				startTime?: string;
			} = {},
		) => ({
			conditionId,
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			outcomes: '["TeamA", "TeamB"]',
			clobTokenIds: '["1", "2"]',
			events: [
				{
					id: `ev-${conditionId}`,
					slug,
					startTime: opts.startTime ?? "2026-12-13T04:00:00Z",
					period: opts.period === undefined ? null : opts.period,
					ended: opts.ended === undefined ? null : opts.ended,
					live: opts.live === undefined ? null : opts.live,
				},
			],
		});

		const fetchImpl = (async (input: string) => {
			const url = new URL(input);
			const cidParam = url.searchParams.get("condition_ids");
			const tag = url.searchParams.get("tag_id");
			const type = url.searchParams.get("sports_market_types");
			const offset = Number(url.searchParams.get("offset") ?? "0");
			let body: unknown[] = [];
			if (cidParam === "0xsoc-cached") {
				body = [
					row("0xsoc-cached", "efl-liv-bor-2026-12-16", {
						period: "1H",
						ended: false,
					}),
				];
			} else if (cidParam === "0xcbb-cold") {
				body = [
					row("0xcbb-cold", "cbb-duke-unc-2026-12-16", {
						period: null,
						ended: false,
						live: true,
					}),
				];
			} else if (
				tag === GAMMA_SOCCER_TAG_ID &&
				type === "moneyline" &&
				offset === 0
			) {
				body = [
					row("0xsoc-cached", "efl-liv-bor-2026-12-16", {
						period: null,
						ended: null,
						live: true,
					}),
				];
			}
			return new Response(
				JSON.stringify(
					new URL(input).pathname === "/markets/keyset"
						? {
								markets: body,
								next_cursor: body.length === 100 ? String(offset + 100) : null,
							}
						: body,
				),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		const client = new GammaLiveGameClient({ fetchImpl, now: () => NOW });
		const universe = await client.readSportsUniverse({
			endDateMin: new Date(NOW - 3_600_000),
			endDateMax: new Date(NOW + 4 * 3_600_000),
		});
		const preSoc = universe.markets.find(
			(m) => m.conditionId === "0xsoc-cached",
		);
		// event.live=true NEVER marks requiresLivePeriod + period=null as live!
		expect(preSoc).toMatchObject({
			sportTag: "soccer",
			requiresLivePeriod: true,
			lifecyclePhase: "pre_start",
			openingLive: false,
		});

		// Subsequent readMarket retains cached soccer tag & normalizes 1H -> openingLive=true
		const liveSoc = await client.readMarket("0xsoc-cached");
		expect(liveSoc).toMatchObject({
			sportTag: "soccer",
			requiresLivePeriod: true,
			lifecyclePhase: "live",
			openingLive: true,
		});

		// Cold readMarket resolves non-null sportTag from eventSlug
		const coldCbb = await client.readMarket("0xcbb-cold");
		expect(coldCbb).toMatchObject({
			sportTag: "cbb",
			requiresLivePeriod: false,
			lifecyclePhase: "live",
			openingLive: true,
		});

		// Pure parseGammaMarketGames gates HT/2H openingLive=false and ignores event.live when ended!==false
		const [htSoc, unendedLive] = parseGammaMarketGames(
			[
				row("0xsoc-ht", "epl-a-b", { period: "HT", ended: false }),
				row("0xnba-unended", "nba-a-b", {
					period: null,
					ended: null,
					live: true,
				}),
			],
			{
				nowMs: NOW,
				resolveSport: ({ conditionId }) =>
					conditionId === "0xsoc-ht"
						? { sportTag: "soccer", requiresLivePeriod: true }
						: {},
			},
		);
		expect(htSoc).toMatchObject({
			lifecyclePhase: "live",
			requiresLivePeriod: true,
			openingLive: false,
		});
		expect(unendedLive).toMatchObject({
			sportTag: "nba",
			lifecyclePhase: "pre_start",
			requiresLivePeriod: false,
		});
	});

	it("bounds GammaLiveGameClient sport/period caches with LRU eviction (bug.5163)", async () => {
		const mkRow = (
			conditionId: string,
			slug: string,
			opts: {
				period?: string | null;
				ended?: boolean | null;
				live?: boolean | null;
			} = {},
		) => ({
			conditionId,
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			outcomes: '["Home", "Away"]',
			clobTokenIds: '["1", "2"]',
			events: [
				{
					id: `ev-${conditionId}`,
					slug,
					startTime: "2026-12-13T04:00:00Z",
					period: opts.period === undefined ? null : opts.period,
					ended: opts.ended === undefined ? null : opts.ended,
					live: opts.live === undefined ? null : opts.live,
				},
			],
		});

		const fetchImpl = (async (input: string) => {
			const url = new URL(input);
			const cidParam = url.searchParams.get("condition_ids");
			const tag = url.searchParams.get("tag_id");
			const type = url.searchParams.get("sports_market_types");
			const offset = Number(url.searchParams.get("offset") ?? "0");
			let body: unknown[] = [];
			if (
				cidParam === "0xsoc-1" ||
				cidParam === "0xsoc-2" ||
				cidParam === "0xsoc-3"
			) {
				const num = cidParam.slice(-1);
				// Use a neutral slug prefix so only cached periodGated metadata identifies soccer gating.
				body = [
					mkRow(cidParam, `friendly-${num}-2026-12-16`, {
						period: null,
						ended: false,
						live: true,
					}),
				];
			} else if (
				tag === GAMMA_SOCCER_TAG_ID &&
				type === "moneyline" &&
				offset === 0
			) {
				body = [
					mkRow("0xsoc-1", "friendly-1-2026-12-16"),
					mkRow("0xsoc-2", "friendly-2-2026-12-16"),
					mkRow("0xsoc-3", "friendly-3-2026-12-16"),
				];
			}
			return new Response(
				JSON.stringify(
					new URL(input).pathname === "/markets/keyset"
						? {
								markets: body,
								next_cursor: body.length === 100 ? String(offset + 100) : null,
							}
						: body,
				),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		const client = new GammaLiveGameClient({
			fetchImpl,
			now: () => NOW,
			maxCacheEntries: 2,
		});
		await client.readSportsUniverse({
			endDateMin: new Date(NOW - 3_600_000),
			endDateMax: new Date(NOW + 4 * 3_600_000),
		});

		// Only the 2 most recently cached entries remain gated: 0xsoc-1 evicted, 0xsoc-2 & 0xsoc-3 retained.
		const one = await client.readMarket("0xsoc-1");
		const two = await client.readMarket("0xsoc-2");
		const three = await client.readMarket("0xsoc-3");
		expect(one?.requiresLivePeriod).toBe(false);
		expect(two?.requiresLivePeriod).toBe(true);
		expect(three?.requiresLivePeriod).toBe(true);
	});
});
