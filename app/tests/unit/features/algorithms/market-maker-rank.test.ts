// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * The v0 market-ranking selector (task.1791071081): the ranked universe's
 * exclusion reasons, the pure ranker's determinism on a 30-market fixture,
 * neg-risk eligibility, the slot hysteresis, and the lane's ranked selector
 * (one `poly.market_maker.rank` line per re-rank, releases after 3 strikes).
 */

import { describe, expect, it } from "vitest";

import {
	GAMMA_SOCCER_TAG_ID,
	GAMMA_UNIVERSE_PAGE_CAP_ROWS,
	GammaLiveGameClient,
} from "@/adapters/server/market-data/gamma-live-game";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	MARKET_RANKER_CONFIG,
	type MarketRankInput,
	rankMarkets,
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

	it("excludes a draw moneyline even when it was read without the soccer tag", () => {
		const universe = buildMarketMakerUniverse(
			[game(1, { sportTag: "epl", marketSlug: "epl-ars-che-2026-12-13-draw" })],
			NOW,
		);
		expect(universe.excluded).toEqual([
			expect.objectContaining({ conditionId: cid(1), reason: "soccer_draw" }),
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
			gameObservation: () => ({ market, observedAtMs: clock.ms }),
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
		const clock = { ms: NOW };
		const live = fixture30();
		const entry = entryFixture(live.slice(0, 6), clock);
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
		const rankLines = () =>
			lines.filter(
				(l) =>
					l.event === "poly.market_maker.rank" &&
					l.ranker_version === "market-ranker/v0",
			);
		await lane.setExecution(true);
		await settle();
		clock.ms += 1_000;
		for (const n of [6, 5, 4]) entry.transition(cid(n));
		listed = live;
		lines.length = 0;
		await run();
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
			held: true,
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
		entry.transition(cid(3));
		expect(started).toEqual([6, 5, 4, 3].map(cid));
		expect(rankLines()).toHaveLength(4);
		await lane.stop();
	});

	it("keeps active sessions when un-enterable already-started markets outrank them below X+5, and still releases one that drops out (bug.5155)", async () => {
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
		const targetIds = [21, 22, 23, 24].map(cid);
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
				l.ranker_version === "market-ranker/v0",
		);
		expect(rankLines).toHaveLength(4);
		expect(rankLines.at(-1)).toMatchObject({
			active_markets: 4,
			struck: [],
			released: [],
			chosen: expect.arrayContaining(
				targetIds.map((condition_id) =>
					expect.objectContaining({ condition_id, held: true }),
				),
			),
		});

		// Missing a held session during a truncated scan logs no phantom strike or release.
		truncated = true;
		listed = live.filter((g) => g.conditionId !== cid(24));
		await run();
		expect(stopped).toEqual([]);
		expect(
			lines
				.filter(
					(l) =>
						l.event === "poly.market_maker.rank" &&
						l.ranker_version === "market-ranker/v0",
				)
				.at(-1),
		).toMatchObject({ struck: [], released: [], active_markets: 4 });
		truncated = false;

		// Removing a held session from the live universe still releases it after 3 strikes.
		listed = listed.filter((g) => g.conditionId !== cid(24));
		await run();
		await run();
		expect(stopped).toEqual([]);
		await run();
		expect(stopped).toEqual([cid(24)]);
		expect(lines).toContainEqual(
			expect.objectContaining({
				phase: "market_released",
				reason: "rank_hysteresis",
				condition_id: cid(24),
				strikes: 3,
				active_markets: 3,
			}),
		);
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
		const heldId = cid(24);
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
						l.ranker_version === "market-ranker/v0",
				)
				.at(-1),
		).toMatchObject({
			active_markets: 1,
			struck: [],
			released: [],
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

	it("pages every list until Gamma runs out, reports a list that hits the bound, and carries the soccer tag to the event's other rows", async () => {
		const urls: URL[] = [];
		const fetchImpl = (async (input: string) => {
			const url = new URL(input);
			urls.push(url);
			const tag = url.searchParams.get("tag_id");
			const type = url.searchParams.get("sports_market_types");
			const offset = Number(url.searchParams.get("offset"));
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
			return new Response(JSON.stringify(body), { status: 200 });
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
		expect(read.pageCapRows).toBe(2_500);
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
		).toHaveLength(25);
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
			const offset = Number(url.searchParams.get("offset"));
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
			return new Response(JSON.stringify(body), { status: 200 });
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
		listed = live.map((market) => ({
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
		}));
		truncated = true;
		lines.length = 0;
		timers.shift()?.();
		await settle();
		const rank = lines.filter(
			(l) =>
				l.event === "poly.market_maker.rank" &&
				l.ranker_version === "market-ranker/v0",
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
});
