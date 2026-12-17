// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Market-maker facts feed and lane (task.1791071054): planner facts from book
 * and rule sources plus Gamma game state (a recorded `/markets` reply,
 * 2026-12-10), the live-NBA selector and the lane's market selection loop;
 * the slate of concurrent sessions and its `slate_full` refusal
 * (task.1791071066); the broad canary's moneyline-and-totals selector, its
 * loss stop, loss budget and open-cost cap (task.1791071078).
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { MarketMakerPlannerConfigSchema } from "@cogni/poly-node-contracts";
import { describe, expect, it } from "vitest";
import {
	classifyGammaMarketLifecycle,
	parseGammaMarketGames,
} from "@/adapters/server/market-data/gamma-live-game";
import {
	bookUpdateFromRead,
	createClockSkewMeter,
} from "@/bootstrap/jobs/market-maker-sources";
import { MarketMakerConfigSchema } from "@/features/algorithms";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerTokenMetadata,
} from "@/features/algorithms/market-maker";
import {
	classifyObservationCondition,
	createMakerRuntimeStateStore,
	createMarketMakerDecider,
	createMarketMakerFactsFeed,
	createMarketMakerRiskReader,
	effectiveSlotMarketCapUsd,
	evaluateCandidateObservation,
	evaluateInitialBatchDispatch,
	gameFromState,
	listLiveCanaryMarkets,
	listLiveNbaMoneylines,
	listLiveNbaMoneylinesAndTotals,
	listLiveSoccerTeamWinsAndSpreads,
	MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS,
	MARKET_MAKER_LIVE_SLATE_MAX_MARKETS,
	MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS,
	MARKET_MAKER_SLATE_MAX_MARKETS,
	MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS,
	type MakerControlObservation,
	type MakerHaltStateWrite,
	type MakerRuntimeConditionState,
	type MarketMakerBookUpdate,
	type MarketMakerGameMarket,
	type MarketMakerRiskLimits,
	type MarketMakerRiskReading,
	marketMakerAssignment,
	marketMakerNightStartMs,
	marketMakerRiskStop,
	marketMakerSlateSize,
	measureMarketMakerRisk,
	planMarketMakerSlate,
	selectLiveNbaMoneyline,
	startMarketMakerLane,
} from "@/features/algorithms/market-maker/runtime";
import { marketMakerTargetId } from "@/shared/util/poly-target-id";

const gamma = JSON.parse(
	readFileSync(
		path.resolve("tests/_fixtures/poly/gamma-nba-moneylines.json"),
		"utf8",
	),
) as { market: unknown[]; moneylines: unknown[] };

const CONDITION =
	"0xe5452abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186718";
const TOKEN_A = "1001";
const TOKEN_B = "1002";
const NOW = Date.parse("2026-12-11T01:00:00Z");
const LANE = {
	lane: "candidate-a",
	billingAccountId: "7d9d3380-cc6f-4a43-9c68-dc0c4830c900",
	createdByUserId: "22222222-2222-4222-8222-222222222222",
	venue: "paper" as const,
	market: { kind: "first_live_nba_moneyline" as const },
	config: DEFAULT_MARKET_MAKER_CONFIG,
};
const ASSIGNMENT = marketMakerAssignment(LANE, CONDITION, [
	{ tokenId: TOKEN_A, outcome: "Cavaliers" },
	{ tokenId: TOKEN_B, outcome: "Heat" },
]);
const RULES: MarketMakerTokenMetadata = {
	tickSize: 0.01,
	minOrderShares: 5,
	minOrderUsdc: 1,
	feeRateBps: 0,
	negRisk: false,
	acceptingOrders: true,
	observedAtMs: NOW - 1_000,
};

const silent = {
	debug() {},
	info() {},
	warn() {},
	error() {},
	child() {
		return silent;
	},
};
const noTimers = {
	setInterval: (() => 0) as unknown as typeof globalThis.setInterval,
	clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
};

function bookSource() {
	let push: ((update: MarketMakerBookUpdate) => void) | null = null;
	let subscribed: readonly string[] = [];
	return {
		get subscribed() {
			return subscribed;
		},
		emit(update: MarketMakerBookUpdate) {
			push?.(update);
		},
		subscribe(
			tokenIds: readonly string[],
			onUpdate: (u: MarketMakerBookUpdate) => void,
		) {
			subscribed = tokenIds;
			push = onUpdate;
			return () => {
				subscribed = [];
				push = null;
			};
		},
	};
}

function top(tokenId: string, bid: number, ask: number): MarketMakerBookUpdate {
	return {
		tokenId,
		book: {
			bestBid: bid,
			bestBidShares: 900,
			bestAsk: ask,
			bestAskShares: 700,
			observedAtMs: NOW - 200,
		},
		unavailableReason: null,
		tickSize: null,
		observedAtMs: NOW - 200,
	};
}

/** The recorded Gamma game, with its start and period overridden per case. */
function recordedGame(startedAt: string, period: string) {
	const state = parseGammaMarketGames(gamma.market)[0]?.state;
	return state ? { ...state, startedAt, period } : null;
}

function feedWith(game: ReturnType<typeof recordedGame>, wakes: number[] = []) {
	const books = bookSource();
	const feed = createMarketMakerFactsFeed({
		assignment: ASSIGNMENT,
		books,
		readMetadata: async () => RULES,
		readGame: async () => game,
		wallNow: () => NOW - 500,
		logger: silent,
		...noTimers,
	});
	feed.subscribe((at) => wakes.push(at));
	return { books, feed };
}

function decider(feed: ReturnType<typeof feedWith>["feed"]) {
	return createMarketMakerDecider({
		assignment: ASSIGNMENT,
		targetId: marketMakerTargetId(CONDITION),
		implementationRevision: "0123456789abcdef0123456789abcdef01234567",
		plannerDigest: "f".repeat(40),
		facts: feed,
		readMarketExposure: async () => [],
		now: () => NOW,
	});
}

const decideInput = {
	nowMs: NOW,
	correlationId: "session-1:1",
	trigger: { reason: "book_change", observedAtMs: NOW - 200 },
	ownOrders: [],
};

/** All ports in these recovery cases resolve on microtasks; no wall-clock waits. */
async function drainLaneMicrotasks() {
	for (let i = 0; i < 128; i += 1) await Promise.resolve();
}

function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("fixture is missing a required value");
	return value;
}

function withNormalizedLifecycle<T extends MarketMakerGameMarket>(
	market: T,
	nowMs?: number | null,
): T {
	const requiresLivePeriod =
		market.requiresLivePeriod ??
		market.sportTag?.trim().toLowerCase() === "soccer";
	const lifecycle = classifyGammaMarketLifecycle({
		closed: market.closed,
		ended: market.state?.ended,
		period: market.state?.period,
		startedAt: market.state?.startedAt,
		requiresLivePeriod,
		nowMs,
	});
	return {
		...market,
		lifecyclePhase: lifecycle.lifecyclePhase,
		requiresLivePeriod: lifecycle.requiresLivePeriod,
		openingLive: lifecycle.openingLive,
	};
}

describe("market-maker facts feed", () => {
	it("reports failed game reads and ignores an older overlapping poll", async () => {
		const market = required(parseGammaMarketGames(gamma.market)[0]);
		let resolveOld: (value: MarketMakerGameMarket | null) => void = () => {};
		let call = 0;
		const feed = createMarketMakerFactsFeed({
			assignment: ASSIGNMENT,
			books: bookSource(),
			readMetadata: async () => RULES,
			readGame: () => {
				call += 1;
				return call === 1
					? new Promise((resolve) => {
							resolveOld = resolve;
						})
					: Promise.reject(new Error("unavailable"));
			},
			wallNow: () => NOW,
			logger: silent,
			...noTimers,
		});
		const old = feed.refresh();
		await feed.refresh();
		expect(feed.gameObservation?.()?.market).toBeNull();
		resolveOld(market);
		await old;
		expect(feed.gameObservation?.()?.market).toBeNull();
		feed.stop();
	});

	it("plans against the clock read with the facts: a frame that landed during a 9 s account read is not stale (2026-12-13 negative ages)", async () => {
		let clock = NOW;
		const books = bookSource();
		const feed = createMarketMakerFactsFeed({
			assignment: ASSIGNMENT,
			books,
			readMetadata: async () => RULES,
			readGame: async () => recordedGame("2026-12-11T00:30:00Z", "Q2"),
			wallNow: () => clock,
			logger: silent,
			...noTimers,
		});
		const decide = createMarketMakerDecider({
			assignment: ASSIGNMENT,
			targetId: marketMakerTargetId(CONDITION),
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: "f".repeat(40),
			facts: feed,
			// The session took nowMs = NOW; the account read takes 9 s, and one
			// frame (both tokens, one receipt stamp) and the game read land in it.
			readMarketExposure: async () => {
				clock = NOW + 9_000;
				const landed = (tokenId: string, bid: number, ask: number) => {
					const update = top(tokenId, bid, ask);
					return {
						...update,
						book: update.book && { ...update.book, observedAtMs: clock },
						observedAtMs: clock,
						// The venue's own clock reads 9 s further ahead: never an age.
						sourceTsMs: clock + 9_000,
					};
				};
				books.emit(landed(TOKEN_A, 0.45, 0.46));
				books.emit(landed(TOKEN_B, 0.54, 0.55));
				await feed.refresh();
				clock = NOW + 9_500;
				return [];
			},
			now: () => clock,
		});
		const decision = await decide({ ...decideInput, nowMs: NOW });
		expect(decision.reason).toBe("quoted");
		expect(decision.reason).not.toBe("stale_facts");
	});

	it("stamps a book update with the local receipt time and keeps the venue time apart", () => {
		const update = bookUpdateFromRead({
			status: "available",
			top: {
				tokenId: TOKEN_A,
				conditionId: CONDITION,
				bestBid: 0.45,
				bestBidSize: 10,
				bestAsk: 0.46,
				bestAskSize: 10,
				tickSize: 0.01,
				sourceTimestampMs: NOW + 9_000,
				receivedAtMonoMs: 1,
				receivedAtWallMs: NOW,
				trigger: "book",
				connectionEpoch: 1,
				venueEpoch: null,
				venueSeq: null,
				quality: "fresh",
			},
		} as unknown as Parameters<typeof bookUpdateFromRead>[0]);
		expect(update.observedAtMs).toBe(NOW);
		expect(update.book?.observedAtMs).toBe(NOW);
		expect(update.sourceTsMs).toBe(NOW + 9_000);
	});

	it("logs one clock-skew line per window with venue-minus-local p50, min and max", () => {
		let clock = NOW;
		const lines: Array<Record<string, unknown>> = [];
		const meter = createClockSkewMeter({
			logger: {
				...silent,
				info(fields: Record<string, unknown>) {
					lines.push(fields);
				},
			} as unknown as Parameters<typeof createClockSkewMeter>[0]["logger"],
			lane: "candidate-a",
			wallNow: () => clock,
		});
		for (const skew of [8_000, 9_000, 6_000]) {
			meter({
				...top(TOKEN_A, 0.45, 0.46),
				observedAtMs: NOW,
				sourceTsMs: NOW + skew,
			});
		}
		expect(lines).toEqual([]);
		clock = NOW + 60_000;
		meter({
			...top(TOKEN_A, 0.45, 0.46),
			observedAtMs: NOW,
			sourceTsMs: NOW + 7_000,
		});
		expect(lines).toEqual([
			expect.objectContaining({
				event: "poly.market_maker.clock_skew",
				lane: "candidate-a",
				samples: 4,
				source_minus_local_ms_p50: 7_000,
				source_minus_local_ms_min: 6_000,
				source_minus_local_ms_max: 9_000,
			}),
		]);
	});

	it("quotes both outcomes from source books, rules and a live recorded game", async () => {
		const { books, feed } = feedWith(
			recordedGame("2026-12-11T00:30:00Z", "Q2"),
		);
		expect(books.subscribed).toEqual([TOKEN_A, TOKEN_B]);
		books.emit(top(TOKEN_A, 0.45, 0.46));
		books.emit(top(TOKEN_B, 0.54, 0.55));
		await feed.refresh();
		const decision = await decider(feed)(decideInput);
		expect(decision.reason).toBe("quoted");
		expect(
			decision.orders.map((order) => [order.tokenId, order.limitPrice]),
		).toEqual([
			[TOKEN_A, 0.45],
			[TOKEN_B, 0.54],
		]);
		expect(decision.record).toMatchObject({
			planner_digest: "f".repeat(40),
			trigger_kind: "book_change",
		});
	});

	it("refuses pre_game on the recorded game while Gamma still says period NS", async () => {
		const { books, feed } = feedWith(
			recordedGame("2026-12-11T00:30:00Z", "NS"),
		);
		books.emit(top(TOKEN_A, 0.45, 0.46));
		books.emit(top(TOKEN_B, 0.54, 0.55));
		await feed.refresh();
		const decision = await decider(feed)(decideInput);
		expect(decision.reason).toBe("pre_game");
		expect(decision.orders).toEqual([]);
	});

	it("blocks on an unavailable book and keeps the source's reason for the record", async () => {
		const { books, feed } = feedWith(
			recordedGame("2026-12-11T00:30:00Z", "Q2"),
		);
		books.emit(top(TOKEN_A, 0.45, 0.46));
		books.emit({
			tokenId: TOKEN_B,
			book: null,
			unavailableReason: "crossed",
			tickSize: null,
			observedAtMs: NOW - 100,
		});
		await feed.refresh();
		expect(feed.bookQuality()).toEqual({
			[TOKEN_A]: null,
			[TOKEN_B]: "crossed",
		});
		const decision = await decider(feed)(decideInput);
		expect(decision).toMatchObject({
			status: "blocked",
			reason: "missing_facts",
		});
		expect(decision.record.book_quality).toEqual({
			[TOKEN_A]: null,
			[TOKEN_B]: "crossed",
		});
	});

	it("reports unchanged metadata refreshes to continuity listeners without quote wakes", async () => {
		const wakes: number[] = [];
		const { feed } = feedWith(
			recordedGame("2026-12-11T00:30:00Z", "Q2"),
			wakes,
		);
		let observations = 0;
		feed.subscribeMetadata?.(() => {
			observations++;
		});
		await feed.refresh();
		const previous = wakes.length;
		await feed.refresh();
		expect(observations).toBe(2);
		expect(wakes).toHaveLength(previous);
		feed.stop();
	});

	it("lets a stream tick change override the cached rule tick", async () => {
		const { books, feed } = feedWith(
			recordedGame("2026-12-11T00:30:00Z", "Q2"),
		);
		await feed.refresh();
		books.emit({ ...top(TOKEN_A, 0.455, 0.456), tickSize: 0.001 });
		expect(feed.current()?.tokens[0]?.metadata?.tickSize).toBe(0.001);
		expect(feed.current()?.tokens[1]?.metadata?.tickSize).toBe(0.01);
	});

	it("wakes on book updates and game changes, not on unchanged polls", async () => {
		const wakes: number[] = [];
		const { books, feed } = feedWith(
			recordedGame("2026-12-11T00:30:00Z", "Q2"),
			wakes,
		);
		books.emit(top(TOKEN_A, 0.45, 0.46));
		expect(wakes).toEqual([NOW - 200]);
		await feed.refresh();
		const afterFirstPoll = wakes.length;
		expect(afterFirstPoll).toBe(3);
		await feed.refresh();
		expect(wakes.length).toBe(afterFirstPoll);
		feed.stop();
		expect(books.subscribed).toEqual([]);
	});

	it("reads the condition's outcome tokens from the recorded Gamma market", () => {
		const [market] = parseGammaMarketGames(gamma.market);
		expect(market?.tokens?.map((token) => token.outcome)).toEqual([
			"Cavaliers",
			"Heat",
		]);
		expect(market?.tokens?.[0]?.tokenId).toMatch(/^[0-9]+$/);
		expect(
			parseGammaMarketGames([
				{ conditionId: "0x1", outcomes: '["A"]', clobTokenIds: '["1","2"]' },
			])[0]?.tokens,
		).toBeNull();
	});

	it("maps game state exactly", () => {
		expect(
			gameFromState(
				{
					teams: [],
					period: "Q4",
					ended: true,
					score: null,
					startedAt: "2026-12-11T00:30:00Z",
					finishedAt: null,
					sport: "nba",
				},
				5,
			),
		).toEqual({
			startedAtMs: Date.parse("2026-12-11T00:30:00Z"),
			ended: true,
			period: "Q4",
			observedAtMs: 5,
		});
		expect(
			gameFromState(
				{
					teams: [],
					period: "NS",
					ended: null,
					score: null,
					startedAt: null,
					finishedAt: null,
					sport: "nba",
				},
				5,
			)?.startedAtMs,
		).toBeNull();
		expect(gameFromState(null, 5)).toBeNull();
	});
});

describe("live NBA selection on the recorded Gamma list", () => {
	it("selects nothing before tip-off, nothing while period is NS, then the earliest started game", () => {
		const games = parseGammaMarketGames(gamma.moneylines);
		expect(
			selectLiveNbaMoneyline(games, Date.parse("2026-12-10T23:58:00Z")),
		).toBeNull();
		// Recorded: start 00:00Z but period NS — not started yet.
		expect(
			selectLiveNbaMoneyline(games, Date.parse("2026-12-11T00:10:00Z")),
		).toBeNull();
		const tipped = games.map((game) =>
			game.state ? { ...game, state: { ...game.state, period: "Q1" } } : game,
		);
		const live = selectLiveNbaMoneyline(
			tipped,
			Date.parse("2026-12-11T00:10:00Z"),
		);
		expect(live?.eventSlug).toMatch(/^nba-/);
		expect(Date.parse(live?.state?.startedAt ?? "")).toBe(
			Date.parse("2026-12-11T00:00:00Z"),
		);
		const ended = tipped.map((game) =>
			game.conditionId === live?.conditionId && game.state
				? { ...game, state: { ...game.state, ended: true } }
				: game,
		);
		expect(
			selectLiveNbaMoneyline(ended, Date.parse("2026-12-11T00:10:00Z"))
				?.conditionId,
		).not.toBe(live?.conditionId);
		expect(games.some((game) => !game.eventSlug?.startsWith("nba-"))).toBe(
			true,
		);
	});
});

describe("market-maker lane", () => {
	it("keeps contract MarketMakerPlannerConfigSchema identical to registry MarketMakerConfigSchema", () => {
		const valid = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			marketCapUsd: 20,
			sizeShares: 5,
			realizedLegCap: false,
		};
		expect(MarketMakerPlannerConfigSchema.safeParse(valid)).toEqual(
			MarketMakerConfigSchema.safeParse(valid),
		);
		// Legacy poly_algorithm_controls rows without optional v1 fields still parse cleanly.
		const legacyRow = {
			pairSum: 0.99,
			levels: 1,
			sizeShares: 5,
			maxSpreadCents: 10,
			inventoryCapShares: 10,
			marketCapUsd: 100,
			realizedLegCap: false,
		};
		expect(MarketMakerPlannerConfigSchema.safeParse(legacyRow)).toEqual(
			MarketMakerConfigSchema.safeParse(legacyRow),
		);
		expect(MarketMakerConfigSchema.safeParse(legacyRow).success).toBe(true);
		const withoutEntry: Record<string, unknown> = { ...valid };
		delete withoutEntry.observationSlots;
		delete withoutEntry.lookaheadMs;
		delete withoutEntry.firstEntryWindowMs;
		expect(MarketMakerPlannerConfigSchema.safeParse(withoutEntry)).toEqual(
			MarketMakerConfigSchema.safeParse(withoutEntry),
		);
		for (const bad of [
			{ ...valid, levels: 2 },
			{ ...valid, pairSum: 2 },
			{ ...valid, marketCapUsd: 0 },
			{ ...valid, observationSlots: 0 },
			{ ...valid, observationSlots: 51 },
			{ ...valid, lookaheadMs: 59_999 },
			{ ...valid, lookaheadMs: 86_400_001 },
			{ ...valid, firstEntryWindowMs: 999 },
			{ ...valid, firstEntryWindowMs: 60_001 },
			{ ...valid, maxSkewTicks: 2 },
			{ ...valid, requoteLagTicks: 2 },
			{ ...valid, engineVersion: "v2" },
			{ ...valid, minHalfSpreadCents: 0 },
			{ ...valid, minHalfSpreadCents: 21 },
			{ ...valid, minHalfSpreadCents: 1.5 },
			{ ...valid, velocityPauseCents: 0 },
			{ ...valid, velocityPauseCents: 21 },
			{ ...valid, velocityPauseCents: 2.5 },
			{ ...valid, minFairPrice: 0 },
			{ ...valid, minFairPrice: 1 },
			{ ...valid, maxFairPrice: 0 },
			{ ...valid, maxFairPrice: 1 },
			{ ...valid, minFairPrice: 0.8, maxFairPrice: 0.2 },
			{ ...valid, minFairPrice: 0.5, maxFairPrice: 0.5 },
			{ ...valid, maxUnhedgedCostUsd: 0 },
			{ ...valid, maxHedgePairSum: 0 },
			{ ...valid, maxHedgePairSum: 2 },
			{ ...valid, extra: 1 },
		]) {
			expect(MarketMakerPlannerConfigSchema.safeParse(bad).success).toBe(false);
			expect(MarketMakerConfigSchema.safeParse(bad).success).toBe(false);
		}
		for (const opt of [
			{ minHalfSpreadCents: 2, velocityPauseCents: 4 },
			{ minFairPrice: 0.2 },
			{ maxFairPrice: 0.8 },
			{
				minFairPrice: 0.2,
				maxFairPrice: 0.8,
				maxUnhedgedCostUsd: 15,
				maxHedgePairSum: 1.01,
			},
		]) {
			expect(
				MarketMakerPlannerConfigSchema.safeParse({ ...valid, ...opt }),
			).toEqual(MarketMakerConfigSchema.safeParse({ ...valid, ...opt }));
			expect(
				MarketMakerPlannerConfigSchema.safeParse({ ...valid, ...opt }).success,
			).toBe(true);
		}
		for (const lat of [0, -1, 5_000, null]) {
			expect(
				MarketMakerPlannerConfigSchema.safeParse({
					...valid,
					cancelP95Ms: lat,
				}).success,
			).toBe(true);
			expect(
				MarketMakerConfigSchema.safeParse({
					...valid,
					cancelP95Ms: lat,
				}).success,
			).toBe(true);
		}
	});

	function startLane(nowRef: { ms: number }, current: { value: boolean }) {
		const retries: Array<() => void> = [];
		const started: string[] = [];
		const stoppedFeeds: number[] = [];
		const lane = startMarketMakerLane({
			lane: LANE,
			isCurrent: () => current.value,
			listGameMarkets: async () =>
				parseGammaMarketGames(gamma.moneylines).map((game) =>
					game.state
						? { ...game, state: { ...game.state, period: "Q1" } }
						: game,
				),
			readConditionTokens: async () => [
				{ tokenId: TOKEN_A, outcome: "Knicks" },
				{ tokenId: TOKEN_B, outcome: "Hornets" },
			],
			createFeed: () => ({
				current: () => null,
				subscribe: () => () => {},
				stop: () => stoppedFeeds.push(1),
				refresh: async () => {},
				bookQuality: () => ({}),
			}),
			startJob: (assignment) => {
				started.push(assignment.conditionId);
				return { state: () => "ready", stop: async () => {} };
			},
			logger: silent,
			now: () => nowRef.ms,
			setTimeout: ((fn: () => void) => {
				retries.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		return { lane, retries, started, stoppedFeeds };
	}

	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

	it("admits distinct markets of the same event after witnessed transitions", async () => {
		let nowMs = NOW;
		const start = NOW + 60_000;
		const tokens = [
			{ tokenId: TOKEN_A, outcome: "A" },
			{ tokenId: TOKEN_B, outcome: "B" },
		];
		const candidates = ["one", "two"].map((id) => ({
			conditionId: id,
			eventId: "same-event",
			eventSlug: "soccer-same-event",
			marketSlug: id,
			sportTag: "soccer",
			sportsMarketType: id === "one" ? "moneyline" : "spreads",
			acceptingOrders: true,
			closed: false,
			tokens,
			tickSize: 0.01,
			outcomeCount: 2,
			liquidityUsd: 15_000,
			volumeUsd: 10_000,
			bestBid: 0.48,
			bestAsk: 0.5,
			endDate: new Date(start + 7_200_000).toISOString(),
			state: {
				...required(recordedGame(new Date(start).toISOString(), "NS")),
				ended: false,
			},
		}));
		const callbacks = new Map<string, () => void>();
		const started: string[] = [];
		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				market: { kind: "ranked_universe", liveSlots: 2, paperSlots: 0 },
				maxMarkets: 2,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 2 },
			},
			listGameMarkets: async () =>
				candidates.map((c) => withNormalizedLifecycle(c, nowMs)),
			listUniverse: async () => ({
				markets: candidates.map((c) => withNormalizedLifecycle(c, nowMs)),
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			readConditionTokens: async () => tokens,
			createFeed: (assignment) => {
				const market = required(
					candidates.find(
						(candidate) => candidate.conditionId === assignment.conditionId,
					),
				);
				return {
					current: () => ({
						conditionId: assignment.conditionId,
						game: null,
						tokens: tokens.map((token) => ({
							...token,
							book: {
								...required(top(token.tokenId, 0.48, 0.5).book),
								observedAtMs: nowMs,
							},
							metadata: { ...RULES, observedAtMs: nowMs },
						})),
					}),
					gameObservation: () => ({
						market: withNormalizedLifecycle(market, nowMs),
						observedAtMs: nowMs,
					}),
					subscribe: (callback) => {
						callbacks.set(assignment.conditionId, () => callback(nowMs));
						return () => callbacks.delete(assignment.conditionId);
					},
					refresh: async () => {},
					stop() {},
					bookQuality: () => ({}),
				};
			},
			startJob: (assignment) => {
				started.push(assignment.conditionId);
				return { state: () => "ready", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: silent,
			now: () => nowMs,
			setTimeout: (() => 0) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		await lane.setExecution(true);
		await tick();
		expect(callbacks.size).toBe(2);
		nowMs += 1_000;
		for (const candidate of candidates) candidate.state.period = "1H";
		for (const callback of [...callbacks.values()]) callback();
		expect(started).toEqual(["one", "two"]);
		await lane.stop();
	});

	it("admits explicit condition selector even when candidate fails market-ranker/v1 universe filters", async () => {
		let nowMs = NOW;
		const start = NOW + 1_000;
		const tokens = [
			{ tokenId: TOKEN_A, outcome: "A" },
			{ tokenId: TOKEN_B, outcome: "B" },
		];
		const candidate = {
			conditionId: CONDITION,
			eventId: "evt-cond",
			eventSlug: "atp-cond-2026-12-15",
			marketSlug: "atp-cond-ml",
			sportTag: "atp",
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			tokens,
			tickSize: 0.01,
			outcomeCount: 2,
			liquidityUsd: 500,
			volumeUsd: 500,
			bestBid: 0.4,
			bestAsk: 0.5,
			endDate: new Date(start + 7_200_000).toISOString(),
			state: {
				...required(recordedGame(new Date(start).toISOString(), "NS")),
				ended: false,
			},
		};
		const callbacks = new Map<string, () => void>();
		const started: string[] = [];
		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				market: { kind: "condition", conditionId: CONDITION },
				maxMarkets: 1,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 1 },
			},
			listGameMarkets: async () => [candidate],
			listUniverse: async () => ({
				markets: [candidate],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			readConditionTokens: async () => tokens,
			createFeed: () => ({
				current: () => ({
					conditionId: CONDITION,
					game: null,
					tokens: tokens.map((token) => ({
						...token,
						book: {
							...required(top(token.tokenId, 0.4, 0.5).book),
							observedAtMs: nowMs,
						},
						metadata: { ...RULES, observedAtMs: nowMs },
					})),
				}),
				gameObservation: () => ({ market: candidate, observedAtMs: nowMs }),
				subscribe: (callback) => {
					callbacks.set(CONDITION, () => callback(nowMs));
					return () => callbacks.delete(CONDITION);
				},
				refresh: async () => {},
				stop() {},
				bookQuality: () => ({}),
			}),
			startJob: (assignment) => {
				started.push(assignment.conditionId);
				return { state: () => "ready", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: silent,
			now: () => nowMs,
			setTimeout: (() => 0) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		await lane.setExecution(true);
		await tick();
		expect(callbacks.size).toBe(1);
		nowMs = start;
		candidate.state.period = "S1";
		callbacks.get(CONDITION)?.();
		await tick();
		expect(started).toEqual([CONDITION]);
		await lane.stop();
	});

	it("arms readiness on initial refresh when metadata resolves asynchronously before game", async () => {
		let nowMs = NOW;
		const start = NOW + 60_000;
		const tokens = [
			{ tokenId: TOKEN_A, outcome: "A" },
			{ tokenId: TOKEN_B, outcome: "B" },
		];
		const candidate = {
			conditionId: CONDITION,
			eventId: "event-1",
			eventSlug: "soccer-event-1",
			marketSlug: "soccer-event-1-home",
			sportTag: "soccer",
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			tokens,
			tickSize: 0.01,
			outcomeCount: 2,
			liquidityUsd: 15_000,
			volumeUsd: 10_000,
			bestBid: 0.48,
			bestAsk: 0.5,
			endDate: new Date(start + 7_200_000).toISOString(),
			state: {
				...required(recordedGame(new Date(start).toISOString(), "NS")),
				ended: false,
			},
		};
		const books = bookSource();
		const started: string[] = [];
		let feedRef: MarketMakerFactsFeedHandle | null = null;
		let resolveMeta: ((value: typeof RULES) => void) | null = null;
		let metaReads = 0;
		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				market: { kind: "ranked_universe", liveSlots: 1, paperSlots: 0 },
				maxMarkets: 1,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 1 },
			},
			listGameMarkets: async () => [withNormalizedLifecycle(candidate, nowMs)],
			listUniverse: async () => ({
				markets: [withNormalizedLifecycle(candidate, nowMs)],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			readConditionTokens: async () => tokens,
			createFeed: (assignment) => {
				const feed = createMarketMakerFactsFeed({
					assignment,
					books,
					readMetadata: () => {
						metaReads += 1;
						if (metaReads === 1) {
							return new Promise((resolve) => {
								resolveMeta = resolve;
							});
						}
						return Promise.resolve(RULES);
					},
					readGame: async () => withNormalizedLifecycle(candidate, nowMs),
					wallNow: () => nowMs,
					logger: silent,
					...noTimers,
				});
				feedRef = feed;
				books.emit({
					...top(TOKEN_A, 0.4, 0.5),
					book: {
						...required(top(TOKEN_A, 0.4, 0.5).book),
						observedAtMs: nowMs,
					},
					observedAtMs: nowMs,
				});
				books.emit({
					...top(TOKEN_B, 0.4, 0.5),
					book: {
						...required(top(TOKEN_B, 0.4, 0.5).book),
						observedAtMs: nowMs,
					},
					observedAtMs: nowMs,
				});
				return feed;
			},
			startJob: (assignment) => {
				started.push(assignment.conditionId);
				return { state: () => "ready", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: silent,
			now: () => nowMs,
			setTimeout: (() => 0) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		await lane.setExecution(true);
		await vi.waitFor(() => expect(resolveMeta).not.toBeNull());
		nowMs += 1;
		resolveMeta?.(RULES);
		await vi.waitFor(() =>
			expect(feedRef?.gameObservation?.()?.market).toBeTruthy(),
		);
		nowMs += 1_000;
		candidate.state.period = "1H";
		await feedRef?.refresh();
		expect(started).toEqual([CONDITION]);
		await lane.stop();
	});

	it("refuses an unwitnessed first-live NBA snapshot", async () => {
		const nowRef = { ms: Date.parse("2026-12-10T23:58:00Z") };
		const h = startLane(nowRef, { value: true });
		await tick();
		expect(h.started).toEqual([]);
		expect(h.retries).toHaveLength(1);
		nowRef.ms = Date.parse("2026-12-11T00:10:00Z");
		h.retries[0]?.();
		await tick();
		expect(h.started).toHaveLength(0);
		await h.lane.stop();
	});

	it("starts no session once the leader that started the lane lost its epoch", async () => {
		const h = startLane(
			{ ms: Date.parse("2026-12-11T00:10:00Z") },
			{ value: false },
		);
		await tick();
		expect(h.started).toEqual([]);
		expect(h.retries).toEqual([]);
	});
});

describe("market-maker slate (task.1791071066)", () => {
	const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
	/** Eleven live NBA moneylines, tipped one minute apart, in start order. */
	const SLATE_NOW = Date.parse("2026-12-11T02:00:00Z");
	const ids = Array.from(
		{ length: 11 },
		(_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}`,
	);
	const games: MarketMakerGameMarket[] = ids.map((conditionId, i) => ({
		conditionId,
		sportsMarketType: "moneyline",
		acceptingOrders: true,
		closed: false,
		eventSlug: `nba-team${i}-team${i + 20}-2026-12-10`,
		state: {
			teams: [],
			period: "Q2",
			ended: false,
			score: null,
			startedAt: new Date(SLATE_NOW - (60 - i) * 60_000).toISOString(),
			finishedAt: null,
			sport: "nba",
		},
	}));

	it("lists every live NBA moneyline in start order; the selector keeps its head", () => {
		const shuffled = [...games].reverse();
		expect(
			listLiveNbaMoneylines(shuffled, SLATE_NOW).map((g) => g.conditionId),
		).toEqual(ids);
		expect(selectLiveNbaMoneyline(shuffled, SLATE_NOW)?.conditionId).toBe(
			ids[0],
		);
	});

	it("admits ten and refuses the eleventh slate_full; a freed slot admits it", () => {
		const finished = new Set<string>();
		const first = planMarketMakerSlate({
			live: ids,
			active: new Set(),
			finished,
			maxMarkets: 10,
		});
		expect(first.admit).toEqual(ids.slice(0, 10));
		expect(first.refuse).toEqual([ids[10]]);
		const full = planMarketMakerSlate({
			live: ids,
			active: new Set(ids.slice(0, 10)),
			finished,
			maxMarkets: 10,
		});
		expect(full).toEqual({ admit: [], refuse: [ids[10]] });
		// The first market finished: its slot is free and it is never re-admitted.
		finished.add(ids[0] as string);
		const freed = planMarketMakerSlate({
			live: ids,
			active: new Set(ids.slice(1, 10)),
			finished,
			maxMarkets: 10,
		});
		expect(freed).toEqual({ admit: [ids[10]], refuse: [] });
	});

	it("defaults to one market and never exceeds twenty live or fifty paper", () => {
		expect(marketMakerSlateSize(undefined)).toBe(1);
		expect(marketMakerSlateSize(0)).toBe(1);
		expect(marketMakerSlateSize(50, "live")).toBe(
			MARKET_MAKER_LIVE_SLATE_MAX_MARKETS,
		);
		expect(MARKET_MAKER_LIVE_SLATE_MAX_MARKETS).toBe(20);
		expect(marketMakerSlateSize(500, "paper")).toBe(
			MARKET_MAKER_SLATE_MAX_MARKETS,
		);
		expect(MARKET_MAKER_SLATE_MAX_MARKETS).toBe(50);
		const many = Array.from(
			{ length: 60 },
			(_, i) => `0x${(i + 1).toString(16).padStart(64, "0")}`,
		);
		expect(
			planMarketMakerSlate({
				live: many,
				active: new Set(),
				finished: new Set(),
				maxMarkets: 500,
			}).admit,
		).toHaveLength(50);
	});

	/** A slate lane over fake ports; every knob a review finding needs. */
	function slateLane(opts: {
		maxMarkets: number;
		live: readonly MarketMakerGameMarket[];
		listFails?: { value: boolean };
		tokensUnreadable?: ReadonlySet<string>;
		stopRejects?: ReadonlySet<string>;
		onStop?: (id: string) => Promise<void>;
		startLive?: boolean;
		risk?: MarketMakerRiskLimits;
		readRisk?: () => Promise<MarketMakerRiskReading>;
		controlStore?: Parameters<typeof startMarketMakerLane>[0]["controlStore"];
		controlRevision?: number;
		stateStore?: Parameters<typeof startMarketMakerLane>[0]["stateStore"];
		refreshFeed?: (conditionId: string) => Promise<void>;
		cancelMarketOrders?: Parameters<
			typeof startMarketMakerLane
		>[0]["cancelMarketOrders"];
		config?: Partial<typeof DEFAULT_MARKET_MAKER_CONFIG>;
		market?:
			| typeof LANE.market
			| { kind: "live_soccer_then_nba" }
			| { kind: "live_nba_moneyline_and_total" };
	}) {
		const nowRef = { ms: SLATE_NOW };
		const timers: Array<() => void> = [];
		const started: string[] = [];
		const stopped: string[] = [];
		const ended = new Set<string>();
		const lines: Array<Record<string, unknown>> = [];
		const callbacks = new Map<string, () => void>();
		const fences: Array<() => boolean> = [];
		let controlEpoch = 0;
		const scenario = {
			nullGame: false,
			book: "fresh" as "fresh" | "disconnected" | "crossed",
			bookQuality: {} as Record<string, string | null>,
			observationAt: null as number | null,
			truncated: false,
			empty: false,
			visibleIds: null as Set<string> | null,
			bookAt: new Map<string, number>(),
			metadataAt: new Map<string, number>(),
			jobStopped: false,
			gameGapLimitMs: 20_000,
		};
		const tokens = [
			{ tokenId: TOKEN_A, outcome: "A" },
			{ tokenId: TOKEN_B, outcome: "B" },
		];
		const candidates = opts.live.map((game, i) => ({
			...game,
			eventId: `event-${game.conditionId}`,
			eventSlug: opts.market
				? game.eventSlug
				: `soccer-team${i}-other${i}-2026-12-11`,
			marketSlug: opts.market ? game.marketSlug : `soccer-${i}`,
			sportTag: opts.market ? game.sportTag : "soccer",
			sportsMarketType: "moneyline",
			tickSize: 0.01,
			outcomeCount: 2,
			liquidityUsd: game.liquidityUsd ?? 15_000,
			volumeUsd: game.volumeUsd ?? 10_000,
			bestBid: 0.48,
			bestAsk: 0.5,
			endDate: new Date(SLATE_NOW + 7_200_000).toISOString(),
			tokens,
			state: {
				...required(
					recordedGame(
						new Date(SLATE_NOW + 120_000).toISOString(),
						opts.startLive ? "1H" : "NS",
					),
				),
				ended: false,
			},
		}));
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
		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				market: opts.market ?? {
					kind: "ranked_universe",
					liveSlots: opts.maxMarkets,
					paperSlots: 0,
				},
				maxMarkets: opts.maxMarkets,
				config: {
					...DEFAULT_MARKET_MAKER_CONFIG,
					observationSlots: opts.maxMarkets,
					...opts.config,
				},
				...(opts.risk ? { risk: opts.risk } : {}),
			},
			...(opts.readRisk ? { readRisk: opts.readRisk } : {}),
			...(opts.controlStore ? { controlStore: opts.controlStore } : {}),
			...(opts.controlRevision !== undefined
				? { controlRevision: opts.controlRevision }
				: {}),
			...(opts.stateStore
				? {
						stateStore: opts.stateStore,
						configHash: "cfg-risk-race",
						plannerDigest: "digest-risk-race",
					}
				: {}),
			...(opts.cancelMarketOrders
				? { cancelMarketOrders: opts.cancelMarketOrders }
				: {}),
			listGameMarkets: async () =>
				candidates.map((m) => withNormalizedLifecycle(m, nowRef.ms)),
			listUniverse: async () => {
				if (opts.listFails?.value) throw new TypeError("gamma down");
				return {
					get gameGapLimitMs() {
						return scenario.gameGapLimitMs;
					},
					markets: scenario.empty
						? []
						: candidates
								.filter(
									(market) =>
										scenario.visibleIds === null ||
										scenario.visibleIds.has(market.conditionId),
								)
								.map((m) => withNormalizedLifecycle(m, nowRef.ms)),
					truncatedByType: scenario.truncated ? { moneyline: 2500 } : {},
					pageCapRows: 2500,
				};
			},
			readConditionTokens: async (id) =>
				opts.tokensUnreadable?.has(id) ? null : tokens,
			createFeed: (assignment) => {
				const market = required(
					candidates.find(
						(candidate) => candidate.conditionId === assignment.conditionId,
					),
				);
				return {
					current: () => ({
						conditionId: assignment.conditionId,
						tokens: tokens.map((token) => ({
							...token,
							book:
								scenario.book === "disconnected"
									? null
									: {
											...required(
												top(
													token.tokenId,
													scenario.book === "crossed" ? 0.6 : 0.4,
													0.5,
												).book,
											),
											observedAtMs:
												scenario.bookAt.get(token.tokenId) ?? nowRef.ms,
										},
							metadata: {
								...RULES,
								observedAtMs:
									scenario.metadataAt.get(token.tokenId) ?? nowRef.ms,
							},
						})),
						game: {
							startedAtMs: SLATE_NOW + 120_000,
							ended: ended.has(assignment.conditionId),
							period: "1H",
							observedAtMs: nowRef.ms,
						},
					}),
					gameObservation: () => ({
						market: scenario.nullGame
							? null
							: withNormalizedLifecycle(
									market,
									scenario.observationAt ?? nowRef.ms,
								),
						observedAtMs: scenario.observationAt ?? nowRef.ms,
					}),
					subscribe: (callback) => {
						callbacks.set(assignment.conditionId, () => callback(nowRef.ms));
						return () => callbacks.delete(assignment.conditionId);
					},
					stop() {},
					refresh: () =>
						opts.refreshFeed?.(assignment.conditionId) ?? Promise.resolve(),
					bookQuality: () => scenario.bookQuality,
				};
			},
			startJob: (assignment, _facts, initialBatch) => {
				started.push(assignment.conditionId);
				if (initialBatch) fences.push(() => initialBatch.allowsDispatch());
				return {
					state: () => (scenario.jobStopped ? "stopped" : "resting"),
					stop: async () => {
						stopped.push(assignment.conditionId);
						if (opts.stopRejects?.has(assignment.conditionId))
							throw new Error("cancel failed");
						await opts.onStop?.(assignment.conditionId);
					},
				};
			},
			captureExecution: () => {
				const captured = controlEpoch;
				return () => captured === controlEpoch;
			},
			logger: capture,
			now: () => nowRef.ms,
			monotonicNow: () => nowRef.ms,
			setTimeout: ((fn: () => void) => {
				timers.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const prepare = async () => {
			await lane.setExecution(true);
			await tick();
		};
		const transition = async () => {
			nowRef.ms += 1_000;
			for (const candidate of candidates) candidate.state.period = "1H";
			for (const callback of [...callbacks.values()]) callback();
			await tick();
		};
		const poll = async () => {
			for (const callback of [...callbacks.values()]) callback();
			await tick();
		};
		const begin = async () => {
			await prepare();
			await transition();
		};
		const control = async (enabled: boolean, revision?: number) => {
			controlEpoch += 1;
			await lane.setExecution(enabled, "cancel_orders", revision);
		};
		const run = async () => {
			timers.shift()?.();
			await tick();
		};
		const phase = (name: string) => lines.filter((l) => l.phase === name);
		return {
			lane,
			nowRef,
			timers,
			started,
			stopped,
			ended,
			lines,
			run,
			phase,
			begin,
			prepare,
			transition,
			control,
			fences,
			candidates,
			scenario,
			poll,
			observed: () => [...callbacks.keys()],
		};
	}

	it.each([
		"null poll",
		"source gap",
		"out of order",
		"changed event",
		"changed tokens",
		"changed schedule",
		"disconnected book",
		"crossed book",
	] as const)(
		"refuses live entry after %s invalidates the pregame witness",
		async (failure) => {
			const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
			await h.prepare();
			const market = required(h.candidates[0]);
			if (failure === "null poll") {
				h.nowRef.ms += 1_000;
				h.scenario.nullGame = true;
				await h.poll();
				h.scenario.nullGame = false;
			} else if (failure === "source gap") h.nowRef.ms += 21_000;
			else if (failure === "out of order")
				h.scenario.observationAt = h.nowRef.ms - 1;
			else if (failure === "changed event") market.eventId = "other-event";
			else if (failure === "changed tokens")
				market.tokens = [
					{ tokenId: "changed", outcome: "A" },
					{ tokenId: TOKEN_B, outcome: "B" },
				];
			else if (failure === "changed schedule")
				market.state.startedAt = new Date(
					h.nowRef.ms + 3 * 3_600_000,
				).toISOString();
			else if (failure === "disconnected book") {
				h.scenario.book = "disconnected";
				h.scenario.bookQuality = {
					[TOKEN_A]: "disconnected",
					[TOKEN_B]: "disconnected",
				};
			} else h.scenario.book = "crossed";
			await h.transition();
			expect(h.started).toEqual([]);
			await h.lane.stop();
		},
	);

	it("refuses a first-seen live soccer snapshot after restart", async () => {
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 1),
			startLive: true,
		});
		await h.prepare();
		await h.run();
		expect(h.started).toEqual([]);
		await h.lane.stop();
	});

	it("cannot arm a new pregame witness after scheduled start", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.prepare();
		h.scenario.nullGame = true;
		h.nowRef.ms += 1_000;
		await h.poll();
		h.scenario.nullGame = false;
		h.nowRef.ms += 120_000;
		await h.poll();
		await h.transition();
		expect(h.started).toEqual([]);
		await h.lane.stop();
	});

	it("invalidates an initial permission when a subsequent scan is truncated", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.begin();
		expect(h.fences[0]?.()).toBe(true);
		h.scenario.truncated = true;
		await h.run();
		expect(h.fences[0]?.()).toBe(false);
		await h.lane.stop();
	});

	it("permanently refuses an admitted permission after a game poll gap", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.begin();
		const transition = h.nowRef.ms;
		h.scenario.observationAt = transition;
		for (let seconds = 4; seconds <= 20; seconds += 4) {
			h.nowRef.ms = transition + seconds * 1_000;
			await h.poll();
			expect(h.fences[0]?.()).toBe(true);
		}
		h.nowRef.ms = transition + 21_000;
		h.scenario.observationAt = h.nowRef.ms;
		await h.poll();
		expect(h.fences[0]?.()).toBe(false);
		h.nowRef.ms += 1_000;
		h.scenario.observationAt = h.nowRef.ms;
		await h.poll();
		expect(h.fences[0]?.()).toBe(false);
		await h.lane.stop();
	});

	it("permanently refuses an admitted permission when book stream health drops and later recovers", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.begin();
		const transition = h.nowRef.ms;
		h.scenario.observationAt = transition;
		h.scenario.bookAt.set(TOKEN_A, transition);
		h.scenario.bookAt.set(TOKEN_B, transition + 4_000);
		h.nowRef.ms = transition + 4_000;
		await h.poll();
		expect(h.fences[0]?.()).toBe(true);
		h.scenario.bookQuality = { [TOKEN_A]: "disconnected", [TOKEN_B]: null };
		h.nowRef.ms = transition + 6_000;
		await h.poll();
		expect(h.fences[0]?.()).toBe(false);
		h.scenario.bookQuality = {};
		h.scenario.bookAt.set(TOKEN_A, h.nowRef.ms);
		h.scenario.bookAt.set(TOKEN_B, h.nowRef.ms);
		await h.poll();
		expect(h.fences[0]?.()).toBe(false);
		await h.lane.stop();
	});

	it("keeps continuous observations eligible until the original strict deadline", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		h.scenario.gameGapLimitMs = 8_000;
		await h.begin();
		const transition = h.nowRef.ms;
		h.scenario.observationAt = transition;
		for (let seconds = 4; seconds <= 28; seconds += 4) {
			h.nowRef.ms = transition + seconds * 1_000;
			if (seconds % 8 === 0) h.scenario.observationAt = h.nowRef.ms;
			await h.poll();
			expect(h.fences[0]?.()).toBe(true);
			expect(h.fences[0]?.()).toBe(true);
		}
		h.nowRef.ms = transition + 30_000;
		expect(h.fences[0]?.()).toBe(false);
		await h.lane.stop();
	});

	it("does not revive an admitted permission when a metadata refresh follows expiry", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		h.scenario.metadataAt.set(TOKEN_A, h.nowRef.ms - 599_000);
		await h.begin();
		const transition = h.nowRef.ms;
		h.scenario.observationAt = transition;
		h.nowRef.ms = transition + 2_000;
		h.scenario.metadataAt.set(TOKEN_A, h.nowRef.ms);
		await h.poll();
		expect(h.fences[0]?.()).toBe(false);
		await h.lane.stop();
	});

	it("keeps permission when metadata refreshes before its prior expiry", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		h.scenario.metadataAt.set(TOKEN_A, h.nowRef.ms - 598_000);
		await h.begin();
		h.scenario.observationAt = h.nowRef.ms;
		h.nowRef.ms += 500;
		h.scenario.metadataAt.set(TOKEN_A, h.nowRef.ms);
		await h.poll();
		h.nowRef.ms += 1_000;
		await h.poll();
		expect(h.fences[0]?.()).toBe(true);
		await h.lane.stop();
	});

	it("awaits one self-stopped job finalizer across concurrent lane shutdown", async () => {
		let release = () => {};
		const stopped = new Promise<void>((resolve) => {
			release = resolve;
		});
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 1),
			onStop: () => stopped,
		});
		await h.begin();
		h.scenario.jobStopped = true;
		const ticking = h.run();
		await tick();
		let complete = false;
		const shutdown = h.lane.stop().then(() => {
			complete = true;
		});
		await tick();
		expect(h.stopped).toEqual([ids[0]]);
		expect(complete).toBe(false);
		release();
		await Promise.all([ticking, shutdown]);
		expect(h.stopped).toEqual([ids[0]]);
	});

	it("drops pregame readiness after a truncated scan", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.prepare();
		h.scenario.truncated = true;
		await h.run();
		await h.transition();
		expect(h.started).toEqual([]);
		await h.lane.stop();
	});

	it("keeps a witnessed delayed start prepared through the scheduled boundary", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.prepare();
		for (let i = 0; i < 13; i += 1) {
			h.nowRef.ms += 10_000;
			await h.poll();
		}
		await h.run();
		await h.transition();
		expect(h.started).toEqual([ids[0]]);
		await h.lane.stop();
	});

	it("prepares a real-Gamma pregame market with ended: null and admits only when 1H reports ended: false", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		required(h.candidates[0]).state.ended = null;
		await h.prepare();
		expect(h.observed()).toEqual([ids[0]]);
		h.nowRef.ms += 1_000;
		required(h.candidates[0]).state.period = "1H";
		await h.poll();
		expect(h.started).toEqual([]);
		await h.lane.stop();

		const h2 = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		required(h2.candidates[0]).state.ended = null;
		await h2.prepare();
		expect(h2.observed()).toEqual([ids[0]]);
		h2.nowRef.ms += 1_000;
		required(h2.candidates[0]).state.period = "1H";
		required(h2.candidates[0]).state.ended = false;
		await h2.poll();
		expect(h2.started).toEqual([ids[0]]);
		await h2.lane.stop();
	});

	it("prepares live_soccer_then_nba soccer candidates with ended: null and admits on 1H ended: false", async () => {
		const soccerGame = {
			...required(games[0]),
			sportTag: "soccer" as const,
		};
		const nbaFallback = {
			...required(games[1]),
			sportTag: "nba" as const,
		};
		const h = slateLane({
			maxMarkets: 1,
			live: [nbaFallback, soccerGame],
			market: { kind: "live_soccer_then_nba" },
		});
		required(h.candidates[0]).state.ended = null;
		required(h.candidates[1]).state.ended = null;
		await h.prepare();
		expect(h.observed()).toEqual([ids[0]]);
		h.nowRef.ms += 1_000;
		required(h.candidates[1]).state.period = "1H";
		await h.poll();
		expect(h.started).toEqual([]);
		await h.lane.stop();

		const h2 = slateLane({
			maxMarkets: 1,
			live: [nbaFallback, soccerGame],
			market: { kind: "live_soccer_then_nba" },
		});
		required(h2.candidates[0]).state.ended = null;
		required(h2.candidates[1]).state.ended = null;
		await h2.prepare();
		expect(h2.observed()).toEqual([ids[0]]);
		h2.nowRef.ms += 1_000;
		required(h2.candidates[1]).state.period = "1H";
		required(h2.candidates[1]).state.ended = false;
		await h2.poll();
		expect(h2.started).toEqual([ids[0]]);
		await h2.lane.stop();
	});

	it("ranks a delayed prepared market at the pregame boundary", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 2) });
		h.scenario.visibleIds = new Set([ids[0] as string]);
		await h.prepare();
		for (let i = 0; i < 380; i += 1) {
			h.nowRef.ms += 10_000;
			await h.poll();
		}
		required(h.candidates[1]).state.startedAt = new Date(
			h.nowRef.ms + 120_000,
		).toISOString();
		h.scenario.visibleIds = null;
		await h.run();
		await h.transition();
		expect(h.started).toEqual([ids[0]]);
		await h.lane.stop();
	});

	it("keeps specialized NBA observation in scheduled-start order", async () => {
		const candidates = [
			{ ...required(games[0]), conditionId: "z" },
			{ ...required(games[1]), conditionId: "a" },
		];
		const h = slateLane({
			maxMarkets: 1,
			live: candidates,
			market: { kind: "first_live_nba_moneyline" },
		});
		required(h.candidates[0]).state.startedAt = new Date(
			h.nowRef.ms + 60_000,
		).toISOString();
		required(h.candidates[1]).state.startedAt = new Date(
			h.nowRef.ms + 1_800_000,
		).toISOString();
		await h.prepare();
		expect(h.observed()).toEqual(["z"]);
		for (let seconds = 0; seconds < 70; seconds += 10) {
			h.nowRef.ms += 10_000;
			await h.poll();
		}
		await h.run();
		expect(h.observed()).toEqual(["z"]);
		await h.lane.stop();
	});

	it("keeps NBA volume ties in scheduled-start order", async () => {
		const candidates = [
			{ ...required(games[0]), conditionId: "z", volumeUsd: 1_000 },
			{ ...required(games[1]), conditionId: "a", volumeUsd: 1_000 },
		];
		const h = slateLane({
			maxMarkets: 1,
			live: candidates,
			market: { kind: "live_nba_moneyline_and_total" },
		});
		required(h.candidates[0]).state.startedAt = new Date(
			h.nowRef.ms + 60_000,
		).toISOString();
		required(h.candidates[1]).state.startedAt = new Date(
			h.nowRef.ms + 1_800_000,
		).toISOString();
		await h.prepare();
		expect(h.observed()).toEqual(["z"]);
		await h.lane.stop();
	});

	it("evicts the lowest-ranked prepared market rather than insertion order when rank 1 arrives", async () => {
		const candidates = [
			{ ...required(games[0]), volumeUsd: 30_000 },
			{ ...required(games[1]), volumeUsd: 20_000 },
			{ ...required(games[2]), volumeUsd: 10_000 },
		];
		const h = slateLane({ maxMarkets: 2, live: candidates });
		required(h.candidates[0]).state.startedAt = new Date(
			h.nowRef.ms + 300_000,
		).toISOString();
		h.scenario.visibleIds = new Set([ids[2] as string]);
		await h.prepare();
		h.scenario.visibleIds = new Set([ids[1] as string, ids[2] as string]);
		await h.run();
		expect([...h.observed()].sort()).toEqual(
			[ids[1] as string, ids[2] as string].sort(),
		);
		for (let i = 0; i < 13; i += 1) {
			h.nowRef.ms += 10_000;
			await h.poll();
		}
		h.scenario.visibleIds = null;
		await h.run();
		expect([...h.observed()].sort()).toEqual(
			[ids[0] as string, ids[1] as string].sort(),
		);
		h.nowRef.ms += 1_000;
		required(h.candidates[1]).state.period = "1H";
		await h.poll();
		expect(h.started).toEqual([ids[1]]);
		await h.lane.stop();
	});

	it("waits on disabled session stops during concurrent lane stop and settles every stop", async () => {
		let releaseSecond = () => {};
		const h = slateLane({
			maxMarkets: 2,
			live: games.slice(0, 2),
			stopRejects: new Set([ids[0] as string]),
			onStop: (id) =>
				id === ids[1]
					? new Promise<void>((resolve) => {
							releaseSecond = resolve;
						})
					: Promise.resolve(),
		});
		await h.begin();
		expect(h.started).toEqual([ids[0], ids[1]]);
		let disableError: unknown = null;
		const disabling = h.lane.setExecution(false).catch((error) => {
			disableError = error;
		});
		let stopDone = false;
		const stopping = h.lane.stop().then(() => {
			stopDone = true;
		});
		await tick();
		expect(stopDone).toBe(false);
		releaseSecond();
		await Promise.all([disabling, stopping]);
		expect(disableError).toBeInstanceOf(Error);
		expect(stopDone).toBe(true);
		expect([...h.stopped].sort()).toEqual(
			[ids[0] as string, ids[1] as string].sort(),
		);
	});

	it("retains a consumed condition across an empty scan and refuses a reranked replay", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.begin();
		expect(h.started).toEqual([ids[0]]);
		h.ended.add(ids[0] as string);
		await h.run();
		await h.run();
		h.scenario.empty = true;
		await h.run();
		h.scenario.empty = false;
		h.ended.clear();
		required(h.candidates[0]).state.period = "NS";
		await h.run();
		await h.transition();
		expect(h.started).toEqual([ids[0]]);
		await h.lane.stop();
	});

	it("discards a witnessed transition while execution is Off", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.prepare();
		await h.control(false);
		await h.transition();
		await h.control(true);
		await h.run();
		expect(h.started).toEqual([]);
		expect(h.phase("entry_discarded")).toHaveLength(1);
		await h.lane.stop();
	});

	it("invalidates an initial dispatch permission across Off and On", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.begin();
		expect(h.fences).toHaveLength(1);
		expect(h.fences[0]?.()).toBe(true);
		await h.control(false);
		await h.control(true);
		expect(h.fences[0]?.()).toBe(false);
		await h.lane.stop();
	});

	it("finishes an active session and does not admit a previously unobserved live market", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 2) });
		await h.begin();
		expect(h.started).toEqual([ids[0]]);
		h.ended.add(ids[0] as string);
		await h.run();
		expect(h.stopped).toEqual([]);
		await h.run();
		expect(h.stopped).toEqual([ids[0]]);
		expect(h.started).toEqual([ids[0]]);
		await h.lane.stop();
	});

	it("a lane stop during a final waits for the active session's cancels", async () => {
		let release = () => {};
		let cancelled = false;
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 1),
			onStop: () =>
				new Promise<void>((resolve) => {
					release = () => {
						cancelled = true;
						resolve();
					};
				}),
		});
		await h.begin();
		expect(h.started).toEqual([ids[0]]);
		h.ended.add(ids[0] as string);
		await h.run();
		h.timers.shift()?.();
		await tick();
		let done = false;
		const stopping = h.lane.stop().then(() => {
			done = true;
		});
		await tick();
		expect(done).toBe(false);
		release();
		await stopping;
		expect(cancelled).toBe(true);
	});

	it("runs ten prepared sessions and does not admit the eleventh after a slot frees", async () => {
		const h = slateLane({ maxMarkets: 10, live: games });
		await h.begin();
		expect(h.started).toEqual(ids.slice(0, 10));
		h.ended.add(ids[3] as string);
		await h.run();
		await h.run();
		expect(h.stopped).toEqual([ids[3]]);
		expect(h.started).toEqual(ids.slice(0, 10));
		await h.lane.stop();
		expect([...h.stopped].sort()).toEqual(ids.slice(0, 10).sort());
	});

	it("skips a market whose tokens are unreadable and fills its slot with the next one, logging the skip once a minute", async () => {
		const h = slateLane({
			maxMarkets: 2,
			live: games.slice(0, 4),
			tokensUnreadable: new Set([ids[0] as string]),
		});
		await h.begin();
		expect(h.started).toEqual([ids[1], ids[2]]);
		expect(h.phase("market_skipped")).toEqual([
			expect.objectContaining({
				reason: "condition_tokens_unavailable",
				condition_id: ids[0],
			}),
		]);
		expect(h.started).not.toContain(ids[3]);
		await h.lane.stop();
	});

	it("logs a failed live list once a minute even when the slate is full", async () => {
		const listFails = { value: false };
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 2), listFails });
		await h.begin();
		expect(h.started).toEqual([ids[0]]);
		listFails.value = true;
		await h.run();
		await h.run(); // same minute: no second line
		expect(h.phase("market_list_failed")).toEqual([
			expect.objectContaining({ reason: "TypeError", active_markets: 1 }),
		]);
		h.nowRef.ms += 60_000;
		await h.run();
		expect(h.phase("market_list_failed")).toHaveLength(2);
		expect(h.timers).toHaveLength(1);
		await h.lane.stop();
	});

	it("keeps active sessions when there are spare observation slots", async () => {
		const h = slateLane({ maxMarkets: 10, live: games.slice(0, 2) });
		await h.begin();
		expect(h.started).toEqual([ids[0], ids[1]]);
		await h.run();
		expect(h.started).toEqual([ids[0], ids[1]]);
		expect(h.stopped).toEqual([]);
		await h.lane.stop();
	});

	it("keeps ticking after a session stop rejects at the final, and admits the next market", async () => {
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 2),
			stopRejects: new Set([ids[0] as string]),
		});
		await h.begin();
		expect(h.started).toEqual([ids[0]]);
		h.ended.add(ids[0] as string);
		await h.run(); // first sight of the final
		await h.run(); // second sight: the stop rejects
		expect(h.stopped).toEqual([ids[0]]);
		expect(h.phase("market_finish_failed")).toEqual([
			expect.objectContaining({ condition_id: ids[0], errorCode: "Error" }),
		]);
		expect(h.started).toEqual([ids[0]]);
		expect(h.timers).toHaveLength(1);
		await h.run(); // the lane is still alive
		expect(h.timers).toHaveLength(1);
		await h.lane.stop();
		expect(h.stopped).toEqual([ids[0]]);
	});
	describe("broad canary money limits (task.1791071078)", () => {
		const LIMITS: MarketMakerRiskLimits = {
			nightLossStopUsd: 30,
			lossBudgetUsd: 100,
			maxOpenCostUsd: 100,
			canaryStartMs: Date.parse("2026-12-10T12:00:00Z"),
		};
		const NIGHT = marketMakerNightStartMs(SLATE_NOW);
		function riskState() {
			const reading = {
				nightStartMs: NIGHT,
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd: 0,
				unmarkedShares: 0,
			};
			const fails = { value: false };
			const calls = { value: 0 };
			return {
				reading,
				fails,
				calls,
				readRisk: async (): Promise<MarketMakerRiskReading> => {
					calls.value += 1;
					if (fails.value) throw new TypeError("ledger down");
					return { ...reading };
				},
			};
		}

		describe("persisted nightly stop identity (bug.5165)", () => {
			const limits = { ...LIMITS, nightLossStopUsd: 15, lossBudgetUsd: 50 };
			function savedStop(
				threshold: number | null | undefined = 15,
				initiallyHalted = true,
			) {
				let observation: MakerControlObservation = {
					observedRevision: 24,
					leaderEpoch: 1,
					buildSha: "halt-build",
					stopStatus: "ENABLED",
					observedAt: new Date(SLATE_NOW),
					haltReason: initiallyHalted ? "night_loss_stop" : null,
					haltNightStartMs: NIGHT,
					haltRevision: 24,
					haltRiskStartMs: limits.canaryStartMs,
					haltLossBudgetUsd: limits.lossBudgetUsd,
					...(threshold !== undefined
						? { haltNightLossStopUsd: threshold }
						: {}),
				};
				const writes: MakerHaltStateWrite[] = [];
				const store = {
					getObservation: async () => ({ ...observation }),
					setHaltState: async (_key: unknown, write: MakerHaltStateWrite) => {
						writes.push({ ...write });
						observation = {
							...observation,
							haltReason: write.reason,
							haltNightStartMs: write.nightStartMs,
							haltRevision: write.revision,
							haltRiskStartMs: write.riskStartMs,
							haltLossBudgetUsd: write.lossBudgetUsd,
							haltNightLossStopUsd: write.nightLossStopUsd ?? null,
						};
					},
				};
				return { store, writes };
			}
			function restoredLane(
				saved: ReturnType<typeof savedStop>,
				risk: MarketMakerRiskLimits,
				readRisk: () => Promise<MarketMakerRiskReading>,
			) {
				return slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					risk,
					readRisk,
					controlStore: saved.store,
					controlRevision: 27,
					config: { sizeShares: 6 },
				});
			}
			function warmState(initial: "active" | "empty" = "active") {
				let exists = initial !== "empty";
				let row: MakerRuntimeConditionState = {
					billingAccountId: LANE.billingAccountId,
					environment: "candidate-a",
					algorithmId: "poly.market-maker.two-sided",
					conditionId: required(ids[0]),
					controlRevision: 27,
					configHash: "cfg-risk-race",
					plannerDigest: "digest-risk-race",
					phase: "active",
					// Match slateLane's persisted first candidate across the refresh.
					eventId: `event-${required(ids[0])}`,
					eventSlug: "soccer-team0-other0-2026-12-11",
					sportTag: "soccer",
					requiresLivePeriod: true,
					startMs: SLATE_NOW - 60_000,
					endMs: SLATE_NOW + 3_600_000,
					tokens: [
						{ tokenId: TOKEN_A, outcome: "A" },
						{ tokenId: TOKEN_B, outcome: "B" },
					],
					armedAtMs: SLATE_NOW - 120_000,
					enteredAtMs: SLATE_NOW - 60_000,
					spentUntilMs: SLATE_NOW + 7_200_000,
					rankStrikes: 0,
					overChecks: 0,
					lastFillAtByToken: null,
					expiresAt: new Date(SLATE_NOW + 7_200_000),
					updatedAt: new Date(SLATE_NOW),
				};
				const store: NonNullable<
					Parameters<typeof startMarketMakerLane>[0]["stateStore"]
				> = {
					loadState: async () => (exists ? [row] : []),
					listActiveForRecovery: async () => [row.conditionId],
					upsertCondition: async (write) => {
						exists = true;
						row = {
							...row,
							...write,
							rankStrikes: write.rankStrikes ?? 0,
							overChecks: write.overChecks ?? 0,
							lastFillAtByToken: write.lastFillAtByToken ?? null,
							updatedAt: new Date(SLATE_NOW),
						};
					},
					clearActiveForAccount: async () => {},
					pruneExpired: async () => 0,
				};
				return { store, row: () => row };
			}

			it("retains the first-night stop when activation after noon defines the saved window", async () => {
				const saved = savedStop(15, false);
				const firstNight = SLATE_NOW - 4 * 3_600_000;
				const firstLimits = { ...limits, canaryStartMs: firstNight };
				const r = riskState();
				r.reading.nightStartMs = firstNight;
				r.reading.nightLossUsd = 17.89;
				const first = restoredLane(saved, firstLimits, r.readRisk);
				await first.prepare();
				await first.lane.stop("handover");
				expect(saved.writes.at(-1)).toMatchObject({
					reason: "night_loss_stop",
					nightStartMs: firstNight,
					nightLossStopUsd: 15,
				});
				r.reading.nightLossUsd = 5;
				const restart = restoredLane(saved, firstLimits, r.readRisk);
				await restart.begin();
				expect(restart.started).toEqual([]);
				expect(restart.phase("risk_resumed")).toEqual([]);
				await restart.lane.stop("handover");
			});

			it("commits a finish intent before cancel despite an unrelated blocked snapshot", async () => {
				const durable = warmState("empty");
				let unblock!: () => void;
				const stuck = new Promise<void>((resolve) => {
					unblock = resolve;
				});
				let commit!: () => void;
				const pending = new Promise<void>((resolve) => {
					commit = resolve;
				});
				const events: string[] = [];
				const h = slateLane({
					live: games.slice(0, 2),
					maxMarkets: 2,
					controlRevision: 27,
					stateStore: {
						...durable.store,
						upsertCondition: async (row) => {
							if (row.conditionId === ids[0] && row.overChecks === 1) {
								events.push("blocked");
								await stuck;
							}
							await durable.store.upsertCondition(row);
						},
						beginRelease: async (_, id) => {
							if (id === ids[1]) {
								events.push("revoking");
								await pending;
								events.push("revoked");
							}
						},
					},
					onStop: async (id) => {
						if (id === ids[1]) events.push("cancel");
					},
				});
				try {
					await h.begin();
					h.ended.add(ids[0] as string);
					h.ended.add(ids[1] as string);
					await h.run();
					h.ended.delete(ids[0] as string);
					await h.run();
					expect(events).toEqual(["blocked", "revoking"]);
					expect(h.stopped).toEqual([]);
					commit();
					await drainLaneMicrotasks();
					expect(events).toEqual(["blocked", "revoking", "revoked", "cancel"]);
				} finally {
					commit();
					unblock();
					await h.lane.stop("handover");
				}
			});
			it("revokes the next witness while a different disarm snapshot is blocked", async () => {
				const durable = warmState("empty");
				const prepared = new Set<string>();
				const revoked = new Set<string>();
				let blocked: string | undefined;
				let unlock = () => {};
				const wait = new Promise<void>((resolve) => {
					unlock = resolve;
				});
				const h = slateLane({
					maxMarkets: 2,
					live: games.slice(0, 2),
					controlRevision: 27,
					stateStore: {
						...durable.store,
						beginRelease: async (_, id) => {
							revoked.add(id);
						},
						upsertCondition: async (row) => {
							if (row.phase === "prepared") prepared.add(row.conditionId);
							if (row.phase === "disarmed") {
								if (!blocked) {
									blocked = row.conditionId;
									await wait;
								}
								prepared.delete(row.conditionId);
							}
						},
					},
				});
				await h.prepare();
				expect(prepared.size).toBe(2);
				h.scenario.empty = true;
				await h.run();
				try {
					expect(blocked).toBeDefined();
					expect(revoked).toEqual(
						new Set([...prepared].filter((id) => id !== blocked)),
					);
				} finally {
					unlock();
					await h.lane.stop("handover");
				}
				expect(prepared.size).toBe(0);
			});

			it.each(["disarmed", "spent"] as const)(
				"retries a failed %s transition before handover and cannot resurrect the old permission",
				async (phase) => {
					const durable = warmState("empty");
					let unavailable = true;
					let failures = 0;
					const store = {
						...durable.store,
						upsertCondition: async (
							write: Parameters<typeof durable.store.upsertCondition>[0],
						) => {
							if (write.phase === phase && unavailable) {
								failures += 1;
								throw new Error("transient_lifecycle_write");
							}
							await durable.store.upsertCondition(write);
						},
					};
					const h = slateLane({
						maxMarkets: 1,
						live: games.slice(0, 1),
						stateStore: store,
						controlRevision: 27,
					});
					if (phase === "spent") {
						await h.begin();
						expect(durable.row().phase).toBe("active");
						h.scenario.jobStopped = true;
					} else {
						await h.prepare();
						expect(durable.row().phase).toBe("prepared");
						h.scenario.empty = true;
					}
					await h.run();
					expect(failures).toBe(1);
					expect(durable.row().phase).toBe(
						phase === "spent" ? "active" : "prepared",
					);
					await h.run();
					expect(failures).toBe(1);
					unavailable = false;
					h.nowRef.ms += 1_000;
					await h.run();
					await h.lane.stop("handover");
					expect(durable.row().phase).toBe(phase);
					const restart = slateLane({
						maxMarkets: 1,
						live: games.slice(0, 1),
						startLive: true,
						stateStore: durable.store,
						controlRevision: 27,
					});
					await restart.begin();
					expect(restart.started).toEqual([]);
					await restart.lane.stop("handover");
				},
			);

			it("orders a delayed active write before Off clear and preserves the newer revision snapshot", async () => {
				const durable = warmState("empty");
				let releaseActive = () => {};
				const active = new Promise<void>((resolve) => {
					releaseActive = resolve;
				});
				let activeStarted = false;
				const transitions: string[] = [];
				const store = {
					...durable.store,
					upsertCondition: async (
						write: Parameters<typeof durable.store.upsertCondition>[0],
					) => {
						if (write.phase === "active") {
							activeStarted = true;
							await active;
						}
						transitions.push(`${write.controlRevision}:${write.phase}`);
						await durable.store.upsertCondition(write);
					},
					clearActiveForAccount: async () => {
						transitions.push("clear");
						await durable.store.clearActiveForAccount({
							billingAccountId: LANE.billingAccountId,
							environment: "candidate-a",
							algorithmId: "poly.market-maker.two-sided",
						});
					},
				};
				const h = slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					stateStore: store,
					controlRevision: 27,
				});
				await h.begin();
				expect(activeStarted).toBe(true);
				await h.control(false, 28);
				releaseActive();
				await h.lane.stop("handover");
				expect(transitions).toEqual([
					"27:prepared",
					"27:active",
					"28:spent",
					"clear",
				]);
				expect(durable.row().phase).toBe("spent");
			});

			it("reports failed lifecycle durability on drain and bounds retained work during a long outage", async () => {
				const durable = warmState("empty");
				let unavailable = false;
				const store = {
					...durable.store,
					upsertCondition: async (
						write: Parameters<typeof durable.store.upsertCondition>[0],
					) => {
						if (unavailable) throw new Error("writer_unavailable");
						await durable.store.upsertCondition(write);
					},
				};
				const many = Array.from({ length: 225 }, (_, index) => ({
					...required(games[0]),
					conditionId: `0x${index.toString(16).padStart(64, "0")}`,
				}));
				const h = slateLane({
					maxMarkets: 1,
					live: many,
					stateStore: store,
					controlRevision: 27,
				});
				await h.prepare();
				unavailable = true;
				for (const market of many.slice(1)) {
					h.scenario.visibleIds = new Set([market.conditionId]);
					await h.run();
				}
				expect(h.phase("entry_ready").length).toBeLessThanOrEqual(200);
				const count = h.phase("entry_ready").length;
				await h.run();
				expect(h.phase("entry_ready")).toHaveLength(count);
				await expect(h.lane.stop("handover")).rejects.toThrow(
					"maker_runtime_state_persist_unconfirmed",
				);
			});

			it("uses the identical active-first bounded selection for hydration and recovery exclusions", async () => {
				const row = warmState().row();
				const writes: string[] = [];
				const writer = {
					transaction: (run: (tx: unknown) => unknown) =>
						run({
							execute: async (statement: unknown) => {
								writes.push(JSON.stringify(statement));
								return [{ owned: true, changed: true }];
							},
						}),
				};
				const record = (conditionId: string, phase = "active") => ({
					billing_account_id: row.billingAccountId,
					environment: row.environment,
					algorithm_id: row.algorithmId,
					condition_id: conditionId,
					control_revision: row.controlRevision,
					config_hash: row.configHash,
					planner_digest: row.plannerDigest,
					phase,
					event_id: row.eventId,
					event_slug: row.eventSlug,
					sport_tag: row.sportTag,
					requires_live_period: row.requiresLivePeriod,
					start_ms: row.startMs,
					end_ms: row.endMs,
					tokens: row.tokens,
					armed_at_ms: row.armedAtMs,
					entered_at_ms: row.enteredAtMs,
					spent_until_ms: row.spentUntilMs,
					expires_at: row.expiresAt,
					updated_at: new Date(
						row.updatedAt.getTime() + (phase === "active" ? 0 : 1_000),
					),
				});
				for (const fixture of [
					[
						record("old-active"),
						...Array.from({ length: 200 }, (_, i) =>
							record(`new-spent-${i}`, "spent"),
						),
					],
					Array.from({ length: 201 }, (_, i) =>
						record(`active-${i.toString().padStart(3, "0")}`),
					),
				]) {
					const queries: string[] = [];
					const client = (
						strings: TemplateStringsArray,
						...values: unknown[]
					) => {
						if (strings[0]?.includes("set_config")) return Promise.resolve([]);
						queries.push(strings.join("?"));
						expect(values.at(-1)).toBe(200);
						return Promise.resolve(fixture.slice(0, 200));
					};
					const store = createMakerRuntimeStateStore(
						writer as never,
						{
							$client: {
								begin: (run: (tx: typeof client) => unknown) => run(client),
							},
						} as never,
					);
					const key = {
						billingAccountId: row.billingAccountId,
						environment: row.environment,
						algorithmId: row.algorithmId,
						controlRevision: row.controlRevision,
						configHash: row.configHash,
						plannerDigest: row.plannerDigest,
					};
					const hydrated = await store.loadState(key);
					const excluded = await store.listActiveForRecovery(key);
					expect(queries[0]).toBe(queries[1]);
					expect(queries[0]).toContain(
						"order by case when phase = 'active' and armed_at_ms is not null and entered_at_ms is not null then 0 else 1 end, updated_at desc, condition_id asc",
					);
					expect(excluded).toEqual(
						hydrated
							.filter((item) => item.phase === "active")
							.map((item) => item.conditionId),
					);
					expect(excluded).not.toContain(fixture[200]?.condition_id);
					await store.upsertCondition(row);
					expect(writes.at(-1)).toContain(
						"poly_maker_runtime_state.control_revision <= excluded.control_revision",
					);
					expect(writes.at(-1)).toContain(
						"poly_maker_runtime_state.expires_at",
					);
					await store.clearActiveForAccount({ ...key, controlRevision: 26 });
					expect(writes.at(-1)).toContain("and control_revision <=");
				}
			});

			it.each([25_000, 30_000, 40_000])(
				"keeps the first observed-live deadline through %sms of warm staging",
				async (delay) => {
					const durable = warmState();
					let releaseWarm = () => {};
					const warm = new Promise<void>((resolve) => {
						releaseWarm = resolve;
					});
					let warming = false;
					const h = slateLane({
						maxMarkets: 2,
						live: games.slice(0, 2),
						stateStore: durable.store,
						controlRevision: 27,
						refreshFeed: (id) => {
							if (id === ids[0]) {
								warming = true;
								return warm;
							}
							return Promise.resolve();
						},
						cancelMarketOrders: async () => {},
					});
					await drainLaneMicrotasks();
					const enabling = h.lane.setExecution(true);
					await drainLaneMicrotasks();
					expect(warming).toBe(true);
					await h.transition();
					const liveAt = h.nowRef.ms;
					for (let elapsed = 10_000; elapsed <= delay; elapsed += 10_000) {
						h.nowRef.ms = liveAt + elapsed;
						await h.poll();
					}
					h.nowRef.ms = liveAt + delay;
					await h.poll();
					releaseWarm();
					await enabling;
					await drainLaneMicrotasks();
					expect(h.started).toEqual(
						delay < 30_000 ? ids.slice(0, 2) : [ids[0]],
					);
					if (delay < 30_000) {
						h.nowRef.ms = liveAt + 29_999;
						expect(h.fences[0]?.()).toBe(true);
						h.nowRef.ms = liveAt + 30_000;
						expect(h.fences[0]?.()).toBe(false);
					}
					await h.lane.stop("handover");
				},
			);

			it("refuses warm start when cumulative loss trips while the facts refresh is pending", async () => {
				const saved = savedStop(15, false);
				const warm = warmState();
				const r = riskState();
				let releaseRefresh = () => {};
				let refreshing = false;
				const refresh = new Promise<void>((resolve) => {
					releaseRefresh = resolve;
				});
				const cancelled: string[] = [];
				const h = slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					risk: limits,
					readRisk: r.readRisk,
					controlRevision: 27,
					controlStore: saved.store,
					stateStore: warm.store,
					refreshFeed: () => {
						refreshing = true;
						return refresh;
					},
					cancelMarketOrders: async (id) => {
						cancelled.push(id);
					},
				});
				await tick(); // The disabled boot finishes one healthy risk poll.
				const enabling = h.lane.setExecution(true);
				await tick();
				expect(refreshing).toBe(true);
				r.reading.totalLossUsd = limits.lossBudgetUsd;
				await h.run(); // The already-scheduled poll overlaps warm refresh.
				expect(saved.writes.at(-1)?.reason).toBe("loss_budget_spent");
				releaseRefresh();
				await enabling;
				await tick();
				expect(h.started).toEqual([]);
				expect(cancelled).toEqual([ids[0]]);
				expect(warm.row().phase).toBe("spent");
				await h.run();
				expect(h.started).toEqual([]);
				await h.lane.stop("handover");
			});

			it("shares the boot and enable risk read so a stale healthy result cannot clear a new cumulative stop", async () => {
				const saved = savedStop(15, false);
				const warm = warmState();
				const r = riskState();
				let release = (_reading: MarketMakerRiskReading) => {};
				const pending = new Promise<MarketMakerRiskReading>((resolve) => {
					release = resolve;
				});
				let reads = 0;
				const h = slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					risk: limits,
					readRisk: () => {
						reads += 1;
						return reads === 1 ? pending : Promise.resolve({ ...r.reading });
					},
					controlRevision: 27,
					controlStore: saved.store,
					stateStore: warm.store,
					cancelMarketOrders: async () => {},
				});
				await tick();
				const enabling = h.lane.setExecution(true);
				await tick();
				expect(reads).toBe(1);
				release({ ...r.reading, totalLossUsd: limits.lossBudgetUsd });
				await enabling;
				await tick();
				expect(h.started).toEqual([]);
				expect(saved.writes.at(-1)?.reason).toBe("loss_budget_spent");
				await h.run();
				expect(reads).toBe(1);
				expect(h.phase("risk_resumed")).toEqual([]);
				await h.lane.stop("handover");
			});

			it.each(["night_loss_stop", "loss_budget_spent"] as const)(
				"retries a failed %s write at the same revision and retains the stop after restart",
				async (reason) => {
					const saved = savedStop(15, false);
					const r = riskState();
					if (reason === "night_loss_stop") r.reading.nightLossUsd = 17.89;
					else r.reading.totalLossUsd = limits.lossBudgetUsd;
					let attempts = 0;
					let unavailable = true;
					const store = {
						...saved.store,
						setHaltState: async (key: unknown, write: MakerHaltStateWrite) => {
							attempts += 1;
							if (unavailable) throw new Error("transient_writer_failure");
							await saved.store.setHaltState(key, write);
						},
					};
					const h = restoredLane({ ...saved, store }, limits, r.readRisk);
					await h.prepare();
					expect(attempts).toBe(1);
					expect(saved.writes).toEqual([]);
					for (let i = 0; i < 3; i += 1) await h.run();
					expect(attempts).toBe(1); // No hot retry loop at a fixed clock.
					h.nowRef.ms += 1_000;
					await h.run();
					expect(attempts).toBe(2);
					unavailable = false;
					h.nowRef.ms += 1_999;
					await h.run();
					expect(attempts).toBe(2);
					h.nowRef.ms += 1;
					await h.run();
					expect(attempts).toBe(3);
					expect(saved.writes.at(-1)).toMatchObject({
						reason,
						revision: 27,
						riskStartMs: limits.canaryStartMs,
						lossBudgetUsd: 50,
						nightLossStopUsd: reason === "night_loss_stop" ? 15 : null,
					});
					await h.lane.stop("handover");
					r.reading.nightLossUsd = 5;
					r.reading.totalLossUsd = 5;
					const restart = restoredLane(saved, limits, r.readRisk);
					await restart.begin();
					expect(restart.started).toEqual([]);
					await restart.lane.stop("handover");
				},
			);

			it.each(["night_loss_stop", "loss_budget_spent"] as const)(
				"reports unconfirmed %s persistence on handover and stops retrying after stop",
				async (reason) => {
					const saved = savedStop(15, false);
					const r = riskState();
					if (reason === "night_loss_stop") r.reading.nightLossUsd = 17.89;
					else r.reading.totalLossUsd = limits.lossBudgetUsd;
					let attempts = 0;
					const store = {
						...saved.store,
						setHaltState: async () => {
							attempts += 1;
							throw new Error("writer_unavailable");
						},
					};
					const h = restoredLane({ ...saved, store }, limits, r.readRisk);
					await h.prepare();
					expect(attempts).toBe(1);
					await expect(h.lane.stop("handover")).rejects.toThrow(
						"maker_halt_persist_unconfirmed",
					);
					expect(attempts).toBe(2); // One final attempt, no shutdown retry loop.
					h.nowRef.ms += 60_000;
					await h.run();
					expect(attempts).toBe(2);
				},
			);

			it("caps prolonged write-failure backoff at one minute and confirms one final recovered drain", async () => {
				const saved = savedStop(15, false);
				const r = riskState();
				r.reading.totalLossUsd = limits.lossBudgetUsd;
				let attempts = 0;
				let unavailable = true;
				const store = {
					...saved.store,
					setHaltState: async (key: unknown, write: MakerHaltStateWrite) => {
						attempts += 1;
						if (unavailable) throw new Error("writer_unavailable");
						await saved.store.setHaltState(key, write);
					},
				};
				const h = restoredLane({ ...saved, store }, limits, r.readRisk);
				await h.prepare();
				let expected = 1;
				for (const delay of [
					1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000,
				]) {
					h.nowRef.ms += delay - 1;
					await h.run();
					expect(attempts).toBe(expected);
					h.nowRef.ms += 1;
					await h.run();
					expect(attempts).toBe(++expected);
				}
				unavailable = false;
				await h.lane.stop("handover");
				expect(attempts).toBe(expected + 1);
				expect(saved.writes.at(-1)).toMatchObject({
					reason: "loss_budget_spent",
					revision: 27,
				});
			});

			it("captures the $15 trigger, keeps it through Off snapshots, and reassesses $17.89 under $50 only after fresh risk", async () => {
				const saved = savedStop();
				const r = riskState();
				r.reading.nightLossUsd = 17.89;
				r.reading.totalLossUsd = 17.89;
				// No saved stop on the first lane: this reading creates the $15 stop.
				const first = slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					risk: limits,
					readRisk: r.readRisk,
					controlRevision: 24,
					controlStore: { ...saved.store, getObservation: async () => null },
				});
				await first.prepare();
				expect(saved.writes.at(-1)).toMatchObject({
					reason: "night_loss_stop",
					nightLossStopUsd: 15,
					revision: 24,
				});
				await first.control(false, 25);
				expect(saved.writes.at(-1)).toMatchObject({
					nightLossStopUsd: 15,
					revision: 25,
				});
				await first.lane.stop("handover");
				let release = (_reading: MarketMakerRiskReading) => {};
				const fresh = new Promise<MarketMakerRiskReading>((resolve) => {
					release = resolve;
				});
				const next = restoredLane(
					saved,
					{ ...limits, nightLossStopUsd: 50 },
					() => fresh,
				);
				await next.prepare();
				expect(next.started).toEqual([]);
				expect(saved.writes.at(-1)?.reason).toBe("night_loss_stop");
				release({ ...r.reading });
				await tick();
				await next.transition();
				expect(next.started).toEqual([ids[0]]);
				expect(next.phase("risk_resumed")).toHaveLength(1);
				expect(saved.writes.at(-1)).toMatchObject({
					reason: null,
					nightLossStopUsd: null,
				});
				await next.lane.stop();
			});

			it.each([
				{ label: "equal", original: 15, current: 15 },
				{ label: "lower", original: 15, current: 10 },
				{ label: "legacy null", original: null, current: 50 },
				{ label: "invalid zero", original: 0, current: 50 },
				{ label: "invalid nonfinite", original: Number.NaN, current: 50 },
			])(
				"retains the $label stop through toggles, unrelated config and restart despite recovered marks",
				async ({ original, current }) => {
					const saved = savedStop(original);
					const r = riskState();
					r.reading.nightLossUsd = 5;
					const h = restoredLane(
						saved,
						{ ...limits, nightLossStopUsd: current },
						r.readRisk,
					);
					await h.begin();
					await h.control(false, 28);
					await h.control(true, 29);
					expect(h.started).toEqual([]);
					expect(h.phase("risk_resumed")).toEqual([]);
					expect(saved.writes.at(-1)).toMatchObject({
						reason: "night_loss_stop",
						nightLossStopUsd: original,
						revision: 29,
					});
					await h.lane.stop("handover");
					const restart = restoredLane(
						saved,
						{ ...limits, nightLossStopUsd: current },
						r.readRisk,
					);
					await restart.begin();
					expect(restart.started).toEqual([]);
					expect(restart.phase("risk_resumed")).toEqual([]);
					await restart.lane.stop();
				},
			);

			it("binds a fresh breach to the raised $50 threshold", async () => {
				const saved = savedStop();
				const r = riskState();
				r.reading.nightLossUsd = 50;
				r.reading.totalLossUsd = 20;
				const h = restoredLane(
					saved,
					{ ...limits, nightLossStopUsd: 50 },
					r.readRisk,
				);
				await h.begin();
				expect(h.started).toEqual([]);
				expect(saved.writes.at(-1)).toMatchObject({
					reason: "night_loss_stop",
					nightLossStopUsd: 50,
				});
				await h.lane.stop("handover");
				r.reading.nightLossUsd = 5;
				const restart = restoredLane(
					saved,
					{ ...limits, nightLossStopUsd: 50 },
					r.readRisk,
				);
				await restart.begin();
				expect(restart.started).toEqual([]);
				await restart.lane.stop();
			});

			it("orders delayed revision snapshots before the successful risk clear", async () => {
				const saved = savedStop();
				let releaseSnapshot = () => {};
				const snapshot = new Promise<void>((resolve) => {
					releaseSnapshot = resolve;
				});
				let calls = 0;
				const store = {
					...saved.store,
					setHaltState: async (key: unknown, write: MakerHaltStateWrite) => {
						calls += 1;
						if (calls === 1) await snapshot;
						await saved.store.setHaltState(key, write);
					},
				};
				let releaseRisk = (_reading: MarketMakerRiskReading) => {};
				const fresh = new Promise<MarketMakerRiskReading>((resolve) => {
					releaseRisk = resolve;
				});
				const h = restoredLane(
					{ ...saved, store },
					{ ...limits, nightLossStopUsd: 50 },
					() => fresh,
				);
				await h.prepare();
				await h.control(false, 28);
				await h.control(true, 29);
				releaseRisk(riskState().reading);
				await tick();
				expect(h.phase("risk_resumed")).toHaveLength(1);
				expect(calls).toBe(1);
				expect(saved.writes).toEqual([]);
				releaseSnapshot();
				await h.lane.stop("handover");
				expect(
					saved.writes.map((write) => [
						write.revision,
						write.reason,
						write.nightLossStopUsd,
					]),
				).toEqual([
					[28, "night_loss_stop", 15],
					[29, "night_loss_stop", 15],
					[29, null, null],
				]);
			});

			it.each([15, 50])(
				"gives cumulative loss priority over the stored nightly stop at limit $%s",
				async (nightLossStopUsd) => {
					const saved = savedStop();
					const r = riskState();
					r.reading.totalLossUsd = 50;
					const h = restoredLane(
						saved,
						{ ...limits, nightLossStopUsd },
						r.readRisk,
					);
					await h.begin();
					expect(h.started).toEqual([]);
					expect(saved.writes.at(-1)).toMatchObject({
						reason: "loss_budget_spent",
						nightLossStopUsd: null,
						riskStartMs: limits.canaryStartMs,
						lossBudgetUsd: 50,
					});
					await h.lane.stop("handover");
					r.reading.totalLossUsd = 0;
					const calls = r.calls.value;
					const restart = restoredLane(
						saved,
						{ ...limits, nightLossStopUsd: 100 },
						r.readRisk,
					);
					await restart.begin();
					expect(restart.started).toEqual([]);
					expect(r.calls.value).toBe(calls);
					await restart.lane.stop();
				},
			);

			it.each([15, 10, 50])(
				"keeps nightly evidence through three unreadable readings and restart with current limit $%s",
				async (nightLossStopUsd) => {
					const saved = savedStop();
					const r = riskState();
					r.fails.value = true;
					const h = restoredLane(
						saved,
						{ ...limits, nightLossStopUsd },
						r.readRisk,
					);
					await h.prepare();
					await h.run();
					await h.run();
					expect(h.phase("risk_stop")).toContainEqual(
						expect.objectContaining({ reason: "risk_unreadable" }),
					);
					expect(h.started).toEqual([]);
					await h.control(false, 28);
					expect(saved.writes.at(-1)).toMatchObject({
						reason: "night_loss_stop",
						nightStartMs: NIGHT,
						nightLossStopUsd: 15,
					});
					await h.lane.stop("handover");
					r.fails.value = false;
					r.reading.nightLossUsd = 5;
					const restart = restoredLane(
						saved,
						{ ...limits, nightLossStopUsd },
						r.readRisk,
					);
					await restart.begin();
					expect(restart.started).toEqual(
						nightLossStopUsd > 15 ? [ids[0]] : [],
					);
					await restart.lane.stop();
				},
			);

			it("keeps the original $15 evidence during open-cost denial under $50 until a healthy reassessment", async () => {
				const saved = savedStop();
				const r = riskState();
				r.reading.nightLossUsd = 17.89;
				r.reading.openCostUsd = limits.maxOpenCostUsd;
				const h = restoredLane(
					saved,
					{ ...limits, nightLossStopUsd: 50 },
					r.readRisk,
				);
				await h.prepare();
				expect(h.started).toEqual([]);
				expect(h.phase("risk_stop")).toContainEqual(
					expect.objectContaining({ reason: "open_cost_cap" }),
				);
				await h.control(false, 28);
				expect(saved.writes.at(-1)).toMatchObject({
					reason: "night_loss_stop",
					nightStartMs: NIGHT,
					nightLossStopUsd: 15,
				});
				await h.lane.stop("handover");
				const restart = restoredLane(
					saved,
					{ ...limits, nightLossStopUsd: 50 },
					r.readRisk,
				);
				await restart.prepare();
				expect(restart.started).toEqual([]);
				r.reading.openCostUsd = 0;
				await restart.run();
				await restart.transition();
				expect(restart.started).toEqual([ids[0]]);
				expect(saved.writes.at(-1)).toMatchObject({
					reason: null,
					nightLossStopUsd: null,
				});
				await restart.lane.stop();
			});

			it("releases a legacy unknown threshold after the normal night rollover", async () => {
				const saved = savedStop(null);
				const r = riskState();
				const h = restoredLane(saved, limits, r.readRisk);
				await h.prepare();
				expect(h.started).toEqual([]);
				h.nowRef.ms += 24 * 60 * 60_000;
				r.reading.nightStartMs += 24 * 60 * 60_000;
				await h.run();
				expect(h.phase("risk_resumed")).toHaveLength(1);
				expect(saved.writes.at(-1)).toMatchObject({
					reason: null,
					nightLossStopUsd: null,
				});
				await h.lane.stop();
			});
		});

		it("halts every session with one risk_stop line at a 30 USD night loss and holds it until the next night", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 3),
				risk: LIMITS,
				readRisk: r.readRisk,
			});
			await h.begin();
			expect(h.started).toEqual(ids.slice(0, 3));
			r.reading.nightLossUsd = 29.99;
			await h.run();
			expect(h.stopped).toEqual([]);
			r.reading.nightLossUsd = 30;
			await h.run();
			expect(h.stopped).toEqual(ids.slice(0, 3));
			expect(h.phase("risk_stop")).toEqual([
				expect.objectContaining({
					reason: "night_loss_stop",
					night_loss_usd: 30,
					night_loss_stop_usd: 30,
					stopped_markets: ids.slice(0, 3),
				}),
			]);
			// The loss recovers on marks: the night stop still holds tonight.
			r.reading.nightLossUsd = 5;
			await h.run();
			expect(h.started).toHaveLength(3);
			expect(h.phase("risk_stop")).toHaveLength(1);
			// The next night starts fresh.
			h.nowRef.ms += 24 * 60 * 60_000;
			r.reading.nightStartMs = NIGHT + 24 * 60 * 60_000;
			r.reading.nightLossUsd = 0;
			await h.run();
			expect(h.phase("risk_resumed")).toEqual([
				expect.objectContaining({ previous_reason: "night_loss_stop" }),
			]);
			expect(h.started).toEqual(ids.slice(0, 3));
			await h.lane.stop();
		});

		it("halts for good once the total loss reaches the 100 USD budget", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 2),
				risk: LIMITS,
				readRisk: r.readRisk,
			});
			await h.begin();
			r.reading.totalLossUsd = 100;
			await h.run();
			expect(h.stopped).toEqual(ids.slice(0, 2));
			expect(h.phase("risk_stop")).toEqual([
				expect.objectContaining({
					reason: "loss_budget_spent",
					total_loss_usd: 100,
				}),
			]);
			h.nowRef.ms += 24 * 60 * 60_000;
			r.reading.nightStartMs = NIGHT + 24 * 60 * 60_000;
			r.reading.totalLossUsd = 0;
			const callsBefore = r.calls.value;
			await h.run();
			expect(h.started).toHaveLength(2);
			expect(r.calls.value).toBe(callsBefore);
			await h.lane.stop();
		});

		it("halts at a 100 USD open cost and admits again once a reading holds", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 2),
				risk: LIMITS,
				readRisk: r.readRisk,
			});
			await h.begin();
			r.reading.openCostUsd = 100;
			await h.run();
			await h.run();
			expect(h.stopped).toEqual(ids.slice(0, 2));
			expect(h.phase("risk_stop")).toEqual([
				expect.objectContaining({
					reason: "open_cost_cap",
					open_cost_usd: 100,
				}),
			]);
			r.reading.openCostUsd = 60;
			await h.run();
			expect(h.started).toEqual(ids.slice(0, 2));
			await h.lane.stop();
		});

		it("admits nothing on a failed reading and halts after three in a row", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 3),
				risk: LIMITS,
				readRisk: r.readRisk,
			});
			await h.begin();
			expect(h.started).toEqual(ids.slice(0, 3));
			r.fails.value = true;
			await h.run();
			await h.run();
			expect(h.stopped).toEqual([]);
			expect(h.phase("risk_read_failed")).toEqual([
				expect.objectContaining({
					reason: "TypeError",
					consecutive_failures: 1,
				}),
			]);
			await h.run();
			expect(h.stopped).toEqual(ids.slice(0, 3));
			expect(h.phase("risk_stop")).toEqual([
				expect.objectContaining({ reason: "risk_unreadable" }),
			]);
			r.fails.value = false;
			await h.run();
			expect(h.started).toHaveLength(3);
			await h.lane.stop();
		});

		it("discards a transition before the canary starts instead of banking it", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 2),
				risk: { ...LIMITS, canaryStartMs: SLATE_NOW + 60_000 },
				readRisk: r.readRisk,
			});
			await h.begin();
			expect(h.started).toEqual([]);
			expect(r.calls.value).toBe(0);
			expect(h.phase("market_pending")).toEqual([
				expect.objectContaining({ reason: "canary_not_started" }),
			]);
			h.nowRef.ms += 60_000;
			await h.run();
			expect(h.started).toEqual([]);
			expect(h.phase("risk_reading")).toEqual([
				expect.objectContaining({ night_loss_usd: 0, open_cost_usd: 0 }),
			]);
			await h.lane.stop();
		});

		it("preserves riskClear while a healthy risk refresh is pending, then drops it on failure", async () => {
			let calls = 0;
			let rejectPending = (_error: Error) => {};
			const h = slateLane({
				maxMarkets: 2,
				live: games.slice(0, 2),
				risk: LIMITS,
				readRisk: () => {
					calls += 1;
					if (calls === 1) {
						return Promise.resolve({
							nightStartMs: NIGHT,
							nightLossUsd: 0,
							totalLossUsd: 0,
							openCostUsd: 0,
							unmarkedShares: 0,
						});
					}
					return new Promise((_resolve, reject) => {
						rejectPending = reject;
					});
				},
			});
			await h.prepare();
			h.nowRef.ms += 1_000;
			required(h.candidates[0]).state.period = "1H";
			await h.poll();
			expect(h.started).toEqual([ids[0]]);
			expect(h.fences[0]?.()).toBe(true);

			const pendingTick = h.run();
			await tick();
			expect(h.fences[0]?.()).toBe(true);
			h.nowRef.ms += 1_000;
			required(h.candidates[1]).state.period = "1H";
			await h.poll();
			expect(h.started).toEqual([ids[0], ids[1]]);

			rejectPending(new Error("risk temporarily down"));
			await pendingTick;
			await tick();
			expect(h.fences[0]?.()).toBe(false);
			await h.lane.stop();
		});

		it("the canary selector admits live soccer markets before a busier live NBA game and refuses the rest slate_full", async () => {
			const r = riskState();
			const soccerGame = (id: string, slug: string, volumeUsd: number) => ({
				...games[0],
				conditionId: id,
				eventSlug: "epl-ips-new-2026-12-10",
				marketSlug: slug,
				sportsMarketType: "moneyline",
				sportTag: "soccer",
				tickSize: 0.01,
				volumeUsd,
				state: { ...games[0]?.state, period: "2H", ended: false },
			});
			const h = slateLane({
				maxMarkets: 2,
				live: [
					{ ...games[0], volumeUsd: 900_000 } as MarketMakerGameMarket,
					soccerGame("0xsoc-a", "epl-ips-new-2026-12-10-ips", 2_000),
					soccerGame("0xsoc-b", "epl-ips-new-2026-12-10-new", 7_000),
					soccerGame("0xsoc-d", "epl-ips-new-2026-12-10-draw", 9_000),
					// A market a paged list returned twice starts once.
					soccerGame("0xsoc-b", "epl-ips-new-2026-12-10-new", 7_000),
				] as MarketMakerGameMarket[],
				market: { kind: "live_soccer_then_nba" },
				risk: LIMITS,
				readRisk: r.readRisk,
			});
			await h.begin();
			expect(h.started).toEqual(["0xsoc-b", "0xsoc-a"]);
			expect(h.started).not.toContain(ids[0]);
			await h.lane.stop();
		});

		it("a lane with limits and no reader admits nothing", async () => {
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 2),
				risk: LIMITS,
			});
			await h.begin();
			expect(h.started).toEqual([]);
			expect(h.phase("risk_read_failed")).toEqual([
				expect.objectContaining({ reason: "Error" }),
			]);
			await h.lane.stop();
		});
	});
});

describe("broad canary selector and risk read (task.1791071078)", () => {
	const NOW_CANARY = Date.parse("2026-12-13T02:00:00Z");
	function market(
		conditionId: string,
		eventSlug: string,
		sportsMarketType: string,
		volumeUsd: number | null,
		options: { startedAt?: string; period?: string; accepting?: boolean } = {},
	): MarketMakerGameMarket {
		return {
			conditionId,
			sportsMarketType,
			acceptingOrders: options.accepting ?? true,
			closed: false,
			eventSlug,
			volumeUsd,
			state: {
				teams: [],
				period: options.period ?? "Q3",
				ended: false,
				score: null,
				startedAt: options.startedAt ?? "2026-12-13T00:00:00Z",
				finishedAt: null,
				sport: eventSlug.split("-")[0] ?? null,
			},
		};
	}

	it("lists every live NBA game's moneyline then its busiest total, games by moneyline volume", () => {
		const games = [
			market("0xa-ml", "nba-cha-was-2026-12-12", "moneyline", 100_000),
			market("0xa-t215", "nba-cha-was-2026-12-12", "totals", 5_000),
			market("0xa-t217", "nba-cha-was-2026-12-12", "totals", 9_000),
			market("0xa-t219", "nba-cha-was-2026-12-12", "totals", null),
			market("0xa-t221", "nba-cha-was-2026-12-12", "totals", 50_000, {
				accepting: false,
			}),
			market("0xb-ml", "nba-den-uta-2026-12-12", "moneyline", 300_000, {
				startedAt: "2026-12-13T01:30:00Z",
			}),
			market("0xb-t230", "nba-den-uta-2026-12-12", "totals", 2_000, {
				startedAt: "2026-12-13T01:30:00Z",
			}),
			market("0xb-sp", "nba-den-uta-2026-12-12", "spreads", 90_000, {
				startedAt: "2026-12-13T01:30:00Z",
			}),
			// Pre-game: tips at 03:00Z.
			market("0xc-ml", "nba-atl-por-2026-12-12", "moneyline", 900_000, {
				startedAt: "2026-12-13T03:00:00Z",
			}),
			market("0xc-t", "nba-atl-por-2026-12-12", "totals", 9_000, {
				startedAt: "2026-12-13T03:00:00Z",
			}),
			// Start time passed but Gamma still says not started.
			market("0xd-ml", "nba-gsw-cle-2026-12-12", "moneyline", 500_000, {
				period: "NS",
			}),
			// Not NBA.
			market("0xe-ml", "cbb-kan-uconn-2026-12-12", "moneyline", 800_000),
		];
		expect(
			listLiveNbaMoneylinesAndTotals(games, NOW_CANARY).map(
				(g) => g.conditionId,
			),
		).toEqual(["0xb-ml", "0xb-t230", "0xa-ml", "0xa-t217"]);
		// The moneyline-only selector is unchanged by totals in the list.
		expect(
			listLiveNbaMoneylines(games, NOW_CANARY).map((g) => g.conditionId),
		).toEqual(["0xa-ml", "0xb-ml"]);
	});

	function soccer(
		conditionId: string,
		marketSlug: string,
		sportsMarketType: string,
		volumeUsd: number,
		options: {
			eventSlug?: string;
			startedAt?: string;
			period?: string;
			tickSize?: number;
		} = {},
	): MarketMakerGameMarket {
		const event = options.eventSlug ?? marketSlug.replace(/-[a-z0-9]+$/, "");
		return withNormalizedLifecycle(
			{
				...market(conditionId, event, sportsMarketType, volumeUsd, {
					startedAt: options.startedAt ?? "2026-12-13T01:00:00Z",
					period: options.period ?? "2H",
				}),
				marketSlug,
				tickSize: options.tickSize ?? 0.01,
				sportTag: "soccer",
				requiresLivePeriod: true,
			},
			NOW_CANARY,
		);
	}

	it("lists live soccer team-wins and each game's busiest spread by volume, never the draw, a 0.001 tick, a postponed game or pre-game", () => {
		const games = [
			soccer("0xs-ips", "epl-ips-new-2026-12-12-ips", "moneyline", 2_000),
			soccer("0xs-new", "epl-ips-new-2026-12-12-new", "moneyline", 7_000),
			soccer("0xs-draw", "epl-ips-new-2026-12-12-draw", "moneyline", 9_000),
			soccer(
				"0xs-sp15",
				"epl-ips-new-2026-12-12-spread-home-1pt5",
				"spreads",
				4_000,
				{
					eventSlug: "epl-ips-new-2026-12-12-more-markets",
				},
			),
			soccer(
				"0xs-sp25",
				"epl-ips-new-2026-12-12-spread-home-2pt5",
				"spreads",
				1_000,
				{
					eventSlug: "epl-ips-new-2026-12-12-more-markets",
				},
			),
			soccer("0xu-liv", "ukr1-liv-dyn-2026-12-12-liv", "moneyline", 50_000, {
				tickSize: 0.001,
			}),
			soccer("0xp-aaa", "isr-aaa-bbb-2026-12-12-aaa", "moneyline", 40_000, {
				period: "POST",
			}),
			soccer("0xf-ccc", "bun-ccc-ddd-2026-12-12-ccc", "moneyline", 30_000, {
				startedAt: "2026-12-13T03:00:00Z",
				period: "NS",
			}),
			// Kicked off, but Gamma states no period and no `ended` (ja3, 2026-12-12).
			{
				...soccer("0xj-osa", "ja3-osa-sag-2026-12-12-osa", "moneyline", 60_000),
				state: {
					teams: [],
					period: null,
					ended: null,
					score: null,
					startedAt: "2026-12-13T01:00:00Z",
					finishedAt: null,
					sport: "ja3",
				},
			},
			// An NBA moneyline with more volume still comes after soccer.
			market("0xn-ml", "nba-cha-was-2026-12-12", "moneyline", 900_000),
			market("0xn-t", "nba-cha-was-2026-12-12", "totals", 5_000),
		];
		expect(
			listLiveSoccerTeamWinsAndSpreads(games, NOW_CANARY).map(
				(g) => g.conditionId,
			),
		).toEqual(["0xs-new", "0xs-sp15", "0xs-ips"]);
		expect(
			listLiveCanaryMarkets(games, NOW_CANARY).map((g) => g.conditionId),
		).toEqual(["0xs-new", "0xs-sp15", "0xs-ips", "0xn-ml", "0xn-t"]);
	});

	it("starts each night at 12:00Z", () => {
		expect(marketMakerNightStartMs(Date.parse("2026-12-13T02:00:00Z"))).toBe(
			Date.parse("2026-12-12T12:00:00Z"),
		);
		expect(marketMakerNightStartMs(Date.parse("2026-12-12T11:59:59Z"))).toBe(
			Date.parse("2026-12-11T12:00:00Z"),
		);
		expect(marketMakerNightStartMs(Date.parse("2026-12-12T12:00:00Z"))).toBe(
			Date.parse("2026-12-12T12:00:00Z"),
		);
	});

	const M1 = "0x1111";
	const M2 = "0x2222";
	const M3 = "0x3333";
	const row = (
		condition: string,
		token: string,
		shares: number,
		usdc: number,
	) => ({
		market_id: `prediction-market:polymarket:${condition}`,
		token_id: token,
		executed_shares: shares,
		executed_usdc: usdc,
	});
	const marks = [
		{
			conditionId: M1,
			closed: false,
			tokens: [{ tokenId: "t1" }, { tokenId: "t2" }],
			outcomePrices: [0.6, 0.4],
		},
		{
			conditionId: M2,
			closed: true,
			tokens: [{ tokenId: "t3" }, { tokenId: "t4" }],
			outcomePrices: [0, 1],
		},
	];

	it("measures loss as cost minus shares at Gamma's price, an unknown mark at 0, and open cost over unresolved markets", () => {
		// Tonight: M1 both legs (cost 9.9, worth 10) and M3 with no mark (cost 2).
		const night = [
			row(M1, "t1", 10, 6.2),
			row(M1, "t2", 10, 3.7),
			row(M3, "t5", 4, 2),
		];
		// Earlier: M2 resolved against our heavy leg (cost 14.5, worth 5).
		const total = [...night, row(M2, "t3", 20, 12), row(M2, "t4", 5, 2.5)];
		const reading = measureMarketMakerRisk({
			nightStartMs: 7,
			night,
			total,
			marks,
		});
		expect(reading.nightStartMs).toBe(7);
		expect(reading.nightLossUsd).toBeCloseTo(1.9, 9);
		expect(reading.totalLossUsd).toBeCloseTo(11.4, 9);
		expect(reading.openCostUsd).toBeCloseTo(11.9, 9);
		expect(reading.costByCondition?.get(M1.toLowerCase())).toBeCloseTo(9.9, 9);
		expect(reading.costByCondition?.has(M2.toLowerCase())).toBe(false);
		expect(reading.unmarkedShares).toBe(4);
	});

	it("adds only a warm market's existing inventory to its share of remaining headroom", () => {
		const input = {
			configuredMarketCapUsd: 50,
			maxOpenCostUsd: 100,
			openCostUsd: 80,
			targetLiveSlots: 2,
		};
		expect(effectiveSlotMarketCapUsd(input)).toBe(10);
		expect(effectiveSlotMarketCapUsd({ ...input, heldCostUsd: 40 })).toBe(50);
		expect(effectiveSlotMarketCapUsd({ ...input, heldCostUsd: 45 })).toBe(50);
	});
	it("stops at the first limit reached: budget, then night, then open cost", () => {
		const limits = {
			nightLossStopUsd: 30,
			lossBudgetUsd: 100,
			maxOpenCostUsd: 100,
			canaryStartMs: 0,
		};
		const base = {
			nightStartMs: 0,
			nightLossUsd: 29.99,
			totalLossUsd: 99.99,
			openCostUsd: 99.99,
			unmarkedShares: 0,
		};
		expect(marketMakerRiskStop(base, limits)).toBeNull();
		expect(marketMakerRiskStop({ ...base, nightLossUsd: 30 }, limits)).toBe(
			"night_loss_stop",
		);
		expect(
			marketMakerRiskStop(
				{ ...base, nightLossUsd: 30, totalLossUsd: 100 },
				limits,
			),
		).toBe("loss_budget_spent");
		expect(marketMakerRiskStop({ ...base, openCostUsd: 100 }, limits)).toBe(
			"open_cost_cap",
		);
		// A profit is never a stop.
		expect(
			marketMakerRiskStop(
				{ ...base, nightLossUsd: -50, totalLossUsd: -50 },
				limits,
			),
		).toBeNull();
	});

	it("reads tonight and the canary since its start from the ledger, and marks each condition once", async () => {
		const sinces: Array<[string, string]> = [];
		const marked: string[][] = [];
		const read = createMarketMakerRiskReader({
			limits: {
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 100,
				canaryStartMs: Date.parse("2026-12-12T12:00:00Z"),
			},
			algorithmId: "poly.market-maker.two-sided",
			exposureSince: async (args) => {
				sinces.push([args.algorithm_id, args.since.toISOString()]);
				return args.since.toISOString() === "2026-12-13T12:00:00.000Z"
					? [row(M1, "t1", 10, 6.2)]
					: [
							row(M1, "t1", 10, 6.2),
							row(M2, "t3", 20, 12),
							row(M2, "t4", 5, 2.5),
						];
			},
			readMarks: async (conditionIds) => {
				marked.push([...conditionIds]);
				return marks;
			},
			now: () => Date.parse("2026-12-14T01:00:00Z"),
		});
		const reading = await read();
		expect(sinces.sort()).toEqual([
			["poly.market-maker.two-sided", "2026-12-12T12:00:00.000Z"],
			["poly.market-maker.two-sided", "2026-12-13T12:00:00.000Z"],
		]);
		expect(marked).toEqual([[M1, M2]]);
		expect(reading.nightStartMs).toBe(Date.parse("2026-12-13T12:00:00Z"));
		expect(reading.nightLossUsd).toBeCloseTo(6.2 - 6, 9);
		expect(reading.totalLossUsd).toBeCloseTo(6.2 - 6 + 14.5 - 5, 9);
	});

	it("parses Gamma volume and index-aligned outcome prices", () => {
		const [parsed] = parseGammaMarketGames([
			{
				conditionId: "0xabc",
				question: "Florida Atlantic Owls vs. UCF Knights",
				sportsMarketType: "totals",
				outcomes: '["Over", "Under"]',
				clobTokenIds: '["11", "12"]',
				outcomePrices: '["0.515", "0.485"]',
				volumeNum: 1234.5,
				events: [{ id: "ev-1", title: "NCAA Basketball" }],
			},
		]);
		expect(parsed).toMatchObject({
			marketTitle: "Florida Atlantic Owls vs. UCF Knights",
			eventTitle: "NCAA Basketball",
			volumeUsd: 1234.5,
			outcomePrices: [0.515, 0.485],
			tokens: [
				{ tokenId: "11", outcome: "Over" },
				{ tokenId: "12", outcome: "Under" },
			],
		});
		const [misaligned] = parseGammaMarketGames([
			{
				conditionId: "0xdef",
				outcomes: '["Over", "Under"]',
				clobTokenIds: '["11", "12"]',
				outcomePrices: '["1"]',
			},
		]);
		expect(misaligned?.outcomePrices).toBeNull();
		expect(misaligned?.volumeUsd).toBeNull();
	});
});

const BASE_NOW = Date.parse("2026-12-15T07:00:00Z");
const TOKENS = [
	{ tokenId: TOKEN_A, outcome: "TeamA" },
	{ tokenId: TOKEN_B, outcome: "TeamB" },
];

function allSportsHarness(opts: {
	readonly markets: Array<{
		readonly conditionId: string;
		readonly eventSlug: string;
		readonly sportTag: string | null;
		readonly sportsMarketType?: string;
		readonly startMs: number;
		readonly endMs?: number;
		readonly period: string | null;
		readonly ended?: boolean | null;
		readonly volumeUsd?: number;
	}>;
	readonly sports?: readonly string[];
	readonly startOffsetMs?: number;
	readonly nowMs?: number;
	readonly observationSlots?: number;
	readonly liveSlots?: number;
	readonly lookaheadMs?: number;
	readonly visibleIds?: Set<string> | null;
}) {
	const clock = { ms: (opts.nowMs ?? BASE_NOW) + (opts.startOffsetMs ?? 0) };
	const timers: Array<() => void> = [];
	const callbacks = new Map<string, () => void>();
	const bookCallbacks = new Map<string, () => void>();
	const started: string[] = [];
	const fences = new Map<string, () => boolean>();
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
	const candidates = opts.markets.map((m) => ({
		conditionId: m.conditionId,
		eventId: `evt-${m.conditionId}`,
		eventSlug: m.eventSlug,
		marketSlug: `${m.eventSlug}-ml`,
		sportTag: m.sportTag,
		sportsMarketType: m.sportsMarketType ?? "moneyline",
		acceptingOrders: true,
		closed: false,
		tokens: TOKENS,
		tickSize: 0.01,
		outcomeCount: 2,
		liquidityUsd: 15_000,
		bestBid: 0.48,
		bestAsk: 0.5,
		volumeUsd: m.volumeUsd ?? 10_000,
		endDate: new Date(m.endMs ?? m.startMs + 6 * 3_600_000).toISOString(),
		state: {
			teams: [],
			period: m.period,
			ended: m.ended ?? false,
			score: null,
			startedAt: new Date(m.startMs).toISOString(),
			finishedAt: null,
			sport: m.sportTag ?? m.eventSlug.split("-")[0] ?? null,
		},
	}));
	const observationSlots = opts.observationSlots ?? 10;
	const liveSlots = opts.liveSlots ?? observationSlots;
	const lane = startMarketMakerLane({
		lane: {
			...LANE,
			market: {
				kind: "ranked_universe",
				liveSlots,
				paperSlots: 0,
				...(opts.sports !== undefined ? { sports: opts.sports } : {}),
			},
			maxMarkets: liveSlots,
			config: {
				...DEFAULT_MARKET_MAKER_CONFIG,
				observationSlots,
				...(opts.lookaheadMs !== undefined
					? { lookaheadMs: opts.lookaheadMs }
					: {}),
			},
		},
		listGameMarkets: async () =>
			candidates.map((c) => withNormalizedLifecycle(c, clock.ms)),
		listUniverse: async () => ({
			markets: (opts.visibleIds
				? candidates.filter((c) => opts.visibleIds?.has(c.conditionId))
				: candidates
			).map((c) => withNormalizedLifecycle(c, clock.ms)),
			truncatedByType: {},
			pageCapRows: 2500,
		}),
		readConditionTokens: async () => TOKENS,
		createFeed: (assignment) => {
			const market = required(
				candidates.find((c) => c.conditionId === assignment.conditionId),
			);
			return {
				current: () => ({
					conditionId: assignment.conditionId,
					game: null,
					tokens: TOKENS.map((token) => ({
						...token,
						book: {
							...required(top(token.tokenId, 0.45, 0.5).book),
							observedAtMs: clock.ms,
						},
						metadata: { ...RULES, observedAtMs: clock.ms },
					})),
				}),
				gameObservation: () => ({
					market: withNormalizedLifecycle(market, clock.ms),
					observedAtMs: clock.ms,
				}),
				subscribe: (callback) => {
					bookCallbacks.set(assignment.conditionId, () => callback(clock.ms));
					return () => bookCallbacks.delete(assignment.conditionId);
				},
				subscribeGame: (callback) => {
					callbacks.set(assignment.conditionId, callback);
					return () => callbacks.delete(assignment.conditionId);
				},
				stop() {},
				refresh: async () => {},
				bookQuality: () => ({}),
			};
		},
		startJob: (assignment, _facts, initialBatch) => {
			started.push(assignment.conditionId);
			fences.set(assignment.conditionId, () => initialBatch.allowsDispatch());
			return { state: () => "resting", stop: async () => {} };
		},
		captureExecution: () => () => true,
		logger: capture,
		now: () => clock.ms,
		monotonicNow: () => clock.ms,
		setTimeout: ((fn: () => void) => {
			timers.push(fn);
			return 0;
		}) as unknown as typeof globalThis.setTimeout,
		clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
	});
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
	const prepare = async () => {
		await lane.setExecution(true);
		await settle();
	};
	const poll = async (id?: string) => {
		if (id) {
			bookCallbacks.get(id)?.();
			callbacks.get(id)?.();
		} else {
			for (const cb of [...bookCallbacks.values()]) cb();
			for (const cb of [...callbacks.values()]) cb();
		}
		await settle();
	};
	const run = async () => {
		timers.shift()?.();
		await settle();
	};
	const advanceTo = (targetMs: number) => {
		while (clock.ms + 4_000 < targetMs) {
			clock.ms += 4_000;
			for (const cb of [...bookCallbacks.values()]) cb();
		}
		clock.ms = targetMs;
		for (const cb of [...bookCallbacks.values()]) cb();
	};
	return {
		lane,
		clock,
		candidates,
		started,
		fences,
		lines,
		observed: () => [...callbacks.keys()],
		prepare,
		poll,
		run,
		advanceTo,
	};
}

describe("all-sports pre-aware event-start entry and sports allowlist (bug.5142)", () => {
	it("admits soccer pre-start null -> 1H and NS -> 1H (preserving ready across brief NS delay past startMs)", async () => {
		const startMs = BASE_NOW + 10_000;
		const h = allSportsHarness({
			markets: [
				{
					conditionId: "0xsoc-null",
					eventSlug: "aus-ade-bri-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
				},
				{
					conditionId: "0xsoc-ns",
					eventSlug: "epl-ars-che-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: "NS",
				},
			],
		});
		await h.prepare();
		expect(h.observed().sort()).toEqual(["0xsoc-ns", "0xsoc-null"]);
		expect(h.lines.filter((l) => l.phase === "entry_ready")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					condition_id: "0xsoc-null",
					event_slug: "aus-ade-bri-2026-12-15",
					sport: "soccer",
				}),
				expect.objectContaining({
					condition_id: "0xsoc-ns",
					event_slug: "epl-ars-che-2026-12-15",
					sport: "soccer",
				}),
			]),
		);

		h.advanceTo(startMs + 1_000);
		// NS survives past startMs; null -> 1H transitions immediately.
		required(h.candidates[0]).state.period = "1H";
		await h.poll("0xsoc-null");
		await h.poll("0xsoc-ns");
		expect(h.started).toEqual(["0xsoc-null"]);
		expect(h.fences.get("0xsoc-null")?.()).toBe(true);

		// Delayed NS transitions to 1H on the next poll.
		h.clock.ms += 2_000;
		required(h.candidates[1]).state.period = "1H";
		await h.poll("0xsoc-ns");
		expect(h.started).toEqual(["0xsoc-null", "0xsoc-ns"]);
		expect(h.fences.get("0xsoc-ns")?.()).toBe(true);
		await h.lane.stop();
	});

	it("rejects soccer POST and soccer null exceeding the 30m grace window without entering even on later 1H", async () => {
		const startMs = BASE_NOW + 30_000;
		const h = allSportsHarness({
			markets: [
				{
					conditionId: "0xsoc-post",
					eventSlug: "epl-post-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: "NS",
				},
				{
					conditionId: "0xsoc-dead-null",
					eventSlug: "ja3-dead-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
				},
				{
					conditionId: "0xsoc-already-post",
					eventSlug: "epl-pre-post-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: "POST",
				},
			],
		});
		await h.prepare();
		// POST in initial list is excluded from preparation.
		expect(h.observed().sort()).toEqual(["0xsoc-dead-null", "0xsoc-post"]);

		h.clock.ms += 10_000;
		required(h.candidates[0]).state.period = "POST";
		await h.poll("0xsoc-post");
		await h.poll("0xsoc-dead-null");

		h.clock.ms += 10_000;
		await h.poll("0xsoc-dead-null");

		// Healthy 10s polls across startMs until past the 30m grace window.
		while (h.clock.ms < startMs + 30 * 60_000 + 1_000) {
			h.clock.ms = Math.min(h.clock.ms + 10_000, startMs + 30 * 60_000 + 1_000);
			await h.poll("0xsoc-dead-null");
		}
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					l.condition_id === "0xsoc-dead-null",
			),
		).toEqual([
			expect.objectContaining({
				phase: "entry_readiness_lost",
				condition_id: "0xsoc-dead-null",
				reason: "live_period_missing_at_start",
			}),
		]);

		// Even if 1H arrives later, ready was cleared and cannot re-arm past startMs.
		h.clock.ms += 5_000;
		required(h.candidates[0]).state.period = "1H";
		required(h.candidates[1]).state.period = "1H";
		await h.poll();
		expect(h.started).toEqual([]);
		await h.lane.stop();
	});

	it("admits non-soccer Scheduled -> live, null -> S1, and null crossing startMs with allowsDispatch true", async () => {
		const startMs = BASE_NOW + 10_000;
		const h = allSportsHarness({
			markets: [
				{
					conditionId: "0xbbl",
					eventSlug: "cbb-sys-mel-2026-12-15",
					sportTag: "cbb",
					startMs,
					endMs: startMs + 7 * 86_400_000,
					period: "Scheduled",
				},
				{
					conditionId: "0xitf",
					eventSlug: "nfl-a-b-2026-12-15",
					sportTag: "nfl",
					startMs,
					endMs: startMs + 7 * 86_400_000,
					period: null,
				},
				{
					conditionId: "0xdota",
					eventSlug: "mlb-ts-fal-2026-12-15",
					sportTag: "mlb",
					startMs,
					endMs: startMs + 6 * 3_600_000,
					period: null,
					ended: null,
				},
			],
		});
		await h.prepare();
		expect(h.observed().sort()).toEqual(["0xbbl", "0xdota", "0xitf"]);

		h.advanceTo(startMs);
		await h.poll("0xbbl");
		expect(h.started).toEqual([]);
		await h.poll("0xdota");
		expect(h.started).toEqual(["0xdota"]);
		expect(h.fences.get("0xdota")?.()).toBe(true);

		// Cricket flips Scheduled -> LIVE; tennis flips null -> S1.
		h.advanceTo(startMs + 2_000);
		required(h.candidates[0]).state.period = "LIVE";
		required(h.candidates[1]).state.period = "S1";
		await h.poll("0xbbl");
		await h.poll("0xitf");
		expect(h.started).toEqual(["0xdota", "0xbbl", "0xitf"]);
		expect(h.fences.get("0xbbl")?.()).toBe(true);
		expect(h.fences.get("0xitf")?.()).toBe(true);

		// Terminal transition during firstEntryWindowMs immediately closes allowsDispatch().
		required(h.candidates[1]).state.period = "FT";
		expect(h.fences.get("0xitf")?.()).toBe(false);
		await h.lane.stop();
	});

	it("refuses late admission without a pre-start witness for both soccer and non-soccer", async () => {
		const startMs = BASE_NOW + 30_000;
		const h = allSportsHarness({
			startOffsetMs: 30_000, // Already at startMs on first scan.
			markets: [
				{
					conditionId: "0xlate-soc",
					eventSlug: "epl-late-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: "1H",
				},
				{
					conditionId: "0xlate-itf",
					eventSlug: "nfl-late-2026-12-15",
					sportTag: "nfl",
					startMs,
					period: "S1",
				},
				{
					conditionId: "0xlate-dota",
					eventSlug: "mlb-late-2026-12-15",
					sportTag: "mlb",
					startMs,
					period: null,
				},
			],
		});
		await h.prepare();
		await h.run();
		expect(h.observed()).toEqual([]);
		expect(h.started).toEqual([]);
		await h.lane.stop();
	});

	it("filters ranked_universe by optional case-insensitive sports allowlist and bounds prepare by startedAt", async () => {
		const startSoon = BASE_NOW + 10_000;
		const startFar = BASE_NOW + 3 * 86_400_000; // Outside 4h lookahead even if returned in +7d band.
		const filtered = allSportsHarness({
			sports: ["Mlb", "SOCCER"],
			markets: [
				{
					conditionId: "0xdota-ok",
					eventSlug: "mlb-a-b-2026-12-15",
					sportTag: "mlb",
					startMs: startSoon,
					period: null,
				},
				{
					conditionId: "0xsoc-ok",
					eventSlug: "epl-a-b-2026-12-15",
					sportTag: "soccer",
					startMs: startSoon,
					period: "NS",
				},
				{
					conditionId: "0xnba-out",
					eventSlug: "nba-a-b-2026-12-15",
					sportTag: null,
					startMs: startSoon,
					period: "NS",
				},
				{
					conditionId: "0xitf-out",
					eventSlug: "nfl-a-b-2026-12-15",
					sportTag: "nfl",
					startMs: startSoon,
					period: null,
				},
			],
		});
		await filtered.prepare();
		expect(filtered.observed().sort()).toEqual(["0xdota-ok", "0xsoc-ok"]);
		filtered.advanceTo(startSoon);
		required(filtered.candidates[1]).state.period = "1H";
		await filtered.poll();
		expect(filtered.started.sort()).toEqual(["0xdota-ok", "0xsoc-ok"]);
		await filtered.lane.stop();

		const allSports = allSportsHarness({
			markets: [
				{
					conditionId: "0xitf-soon",
					eventSlug: "nfl-soon-2026-12-15",
					sportTag: "nfl",
					startMs: startSoon,
					endMs: startSoon + 7 * 86_400_000,
					period: null,
				},
				{
					conditionId: "0xitf-far",
					eventSlug: "nfl-far-2026-12-18",
					sportTag: "nfl",
					startMs: startFar,
					endMs: startFar + 7 * 86_400_000,
					period: null,
				},
			],
		});
		await allSports.prepare();
		expect(allSports.observed()).toEqual(["0xitf-soon"]);
		await allSports.lane.stop();
	});

	it("preserves readiness on quiet healthy books >20s and across liveTransition, drops on unhealthy bookQuality with structured reason (bug.5144)", async () => {
		const startMs = BASE_NOW + 60_000;
		const clock = { ms: BASE_NOW };
		const bookObservedAt = { ms: BASE_NOW };
		const qualityByCondition = new Map<string, Record<string, string | null>>();
		const callbacks = new Map<string, () => void>();
		const bookCallbacks = new Map<string, () => void>();
		const started: Array<{
			id: string;
			requiresLivePeriod: boolean | undefined;
		}> = [];
		const fences = new Map<string, () => boolean>();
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
		const candidates: MarketMakerGameMarket[] = [
			{
				conditionId: "0xcric-early",
				eventId: "evt-cric",
				eventSlug: "cbb-brh-sys-2026-12-15",
				marketSlug: "cbb-brh-sys-ml",
				sportTag: "cbb",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				tokens: TOKENS,
				tickSize: 0.01,
				outcomeCount: 2,
				liquidityUsd: 15_000,
				bestBid: 0.45,
				bestAsk: 0.46,
				volumeUsd: 80_000,
				endDate: new Date(startMs + 7 * 86_400_000).toISOString(),
				state: {
					teams: [],
					period: "Scheduled",
					ended: false,
					score: null,
					startedAt: new Date(startMs).toISOString(),
					finishedAt: null,
					sport: "cbb",
				},
			},
			{
				conditionId: "0xdota-wait",
				eventId: "evt-dota",
				eventSlug: "mlb-a-b-2026-12-15",
				marketSlug: "mlb-a-b-ml",
				sportTag: "mlb",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				tokens: TOKENS,
				tickSize: 0.01,
				outcomeCount: 2,
				liquidityUsd: 15_000,
				bestBid: 0.48,
				bestAsk: 0.49,
				volumeUsd: 50_000,
				endDate: new Date(startMs + 6 * 3_600_000).toISOString(),
				state: {
					teams: [],
					period: "Scheduled",
					ended: false,
					score: null,
					startedAt: new Date(startMs).toISOString(),
					finishedAt: null,
					sport: "mlb",
				},
			},
			{
				conditionId: "0xatp-drop",
				eventId: "evt-atp",
				eventSlug: "nfl-a-b-2026-12-15",
				marketSlug: "nfl-a-b-ml",
				sportTag: "nfl",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				tokens: TOKENS,
				tickSize: 0.01,
				outcomeCount: 2,
				liquidityUsd: 15_000,
				bestBid: 0.48,
				bestAsk: 0.49,
				volumeUsd: 40_000,
				endDate: new Date(startMs + 6 * 3_600_000).toISOString(),
				state: {
					teams: [],
					period: "Scheduled",
					ended: false,
					score: null,
					startedAt: new Date(startMs).toISOString(),
					finishedAt: null,
					sport: "nfl",
				},
			},
		];
		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				market: { kind: "ranked_universe", liveSlots: 10, paperSlots: 0 },
				maxMarkets: 10,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 10 },
			},
			listGameMarkets: async () => candidates,
			listUniverse: async () => ({
				markets: candidates,
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			readConditionTokens: async () => TOKENS,
			createFeed: (assignment) => {
				const market = required(
					candidates.find((c) => c.conditionId === assignment.conditionId),
				);
				return {
					current: () => ({
						conditionId: assignment.conditionId,
						game: null,
						tokens: TOKENS.map((token) => ({
							...token,
							book: {
								...required(top(token.tokenId, 0.45, 0.46).book),
								observedAtMs: bookObservedAt.ms,
							},
							metadata: { ...RULES, observedAtMs: clock.ms },
						})),
					}),
					gameObservation: () => ({ market, observedAtMs: clock.ms }),
					subscribe: (callback) => {
						bookCallbacks.set(assignment.conditionId, () => callback(clock.ms));
						return () => bookCallbacks.delete(assignment.conditionId);
					},
					subscribeGame: (callback) => {
						callbacks.set(assignment.conditionId, callback);
						return () => callbacks.delete(assignment.conditionId);
					},
					stop() {},
					refresh: async () => {},
					bookQuality: () =>
						qualityByCondition.get(assignment.conditionId) ?? {
							[TOKEN_A]: null,
							[TOKEN_B]: null,
						},
				};
			},
			startJob: (assignment, _facts, initialBatch) => {
				started.push({
					id: assignment.conditionId,
					requiresLivePeriod: assignment.requiresLivePeriod,
				});
				fences.set(assignment.conditionId, () => initialBatch.allowsDispatch());
				return { state: () => "resting", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: capture,
			now: () => clock.ms,
			monotonicNow: () => clock.ms,
			setTimeout: (() => 0) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
		await lane.setExecution(true);
		await settle();
		expect(lines.filter((l) => l.phase === "entry_ready")).toHaveLength(3);

		// Quiet healthy books for 10s, 20s, and 35s (>20s!) across game polls and single-token subscribe wakes: zero entry_readiness_lost!
		for (const delta of [10_000, 10_000, 15_000]) {
			clock.ms += delta;
			bookCallbacks.get("0xcric-early")?.();
			bookCallbacks.get("0xdota-wait")?.();
			callbacks.get("0xcric-early")?.();
			callbacks.get("0xdota-wait")?.();
			callbacks.get("0xatp-drop")?.();
			await settle();
		}
		expect(lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual([]);

		// Stream disconnect on 0xatp-drop logs structured reason + book_age_ms once.
		qualityByCondition.set("0xatp-drop", {
			[TOKEN_A]: "disconnected",
			[TOKEN_B]: null,
		});
		bookCallbacks.get("0xatp-drop")?.();
		await settle();
		expect(
			lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" && l.condition_id === "0xatp-drop",
			),
		).toEqual([
			expect.objectContaining({
				phase: "entry_readiness_lost",
				condition_id: "0xatp-drop",
				reason: "book_disconnected",
				book_age_ms: 35_000,
			}),
		]);

		// Early period="Live" with ended=null preserves readiness even with quiet 35s book; "1/3" before startMs preserves readiness too.
		required(candidates[0].state).period = "Live";
		required(candidates[0].state).ended = null;
		required(candidates[1].state).period = "1/3";
		callbacks.get("0xcric-early")?.();
		callbacks.get("0xdota-wait")?.();
		await settle();
		expect(started).toEqual([]);

		// Exact liveTransition === true tick with book STILL quiet (37s old!): must NOT wipe candidate.ready!
		clock.ms += 2_000;
		required(candidates[0].state).ended = false;
		callbacks.get("0xcric-early")?.();
		await settle();
		expect(started.map((s) => s.id)).toEqual(["0xcric-early"]);
		expect(fences.get("0xcric-early")?.()).toBe(true);
		expect(
			lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					(l.condition_id === "0xcric-early" ||
						l.condition_id === "0xdota-wait"),
			),
		).toEqual([]);

		// Quiet book across remaining 10s game polls through startMs (book now 60s old): dota2 enters cleanly at startMs!
		for (const nextMs of [BASE_NOW + 45_000, BASE_NOW + 55_000, startMs]) {
			clock.ms = nextMs;
			callbacks.get("0xdota-wait")?.();
			await settle();
		}
		expect(started.map((s) => s.id)).toEqual(["0xcric-early", "0xdota-wait"]);
		expect(fences.get("0xdota-wait")?.()).toBe(true);
		await lane.stop();
	});

	it("gates actual quoting on 5s book freshness in planner while keeping lane readiness across quiet >20s books and liveTransition (bug.5144)", async () => {
		const startMs = BASE_NOW + 60_000;
		const clock = { ms: BASE_NOW };
		const books = bookSource();
		const market: MarketMakerGameMarket = {
			conditionId: "0xquiet-live",
			eventId: "evt-quiet-live",
			eventSlug: "cbb-a-b-2026-12-15",
			marketSlug: "cbb-a-b-ml",
			sportTag: "cbb",
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			tokens: TOKENS,
			tickSize: 0.01,
			outcomeCount: 2,
			liquidityUsd: 15_000,
			bestBid: 0.45,
			bestAsk: 0.46,
			volumeUsd: 80_000,
			endDate: new Date(startMs + 7 * 86_400_000).toISOString(),
			state: {
				teams: [],
				period: "Scheduled",
				ended: false,
				score: null,
				startedAt: new Date(startMs).toISOString(),
				finishedAt: null,
				sport: "cbb",
			},
		};
		let feedRef: MarketMakerFactsFeedHandle | null = null;
		let admittedFence: (() => boolean) | null = null;
		const started: string[] = [];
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
		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				market: { kind: "ranked_universe", liveSlots: 1, paperSlots: 0 },
				maxMarkets: 1,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 1 },
			},
			listGameMarkets: async () => [market],
			listUniverse: async () => ({
				markets: [market],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			readConditionTokens: async () => TOKENS,
			createFeed: (assignment) => {
				const feed = createMarketMakerFactsFeed({
					assignment,
					books,
					readMetadata: async () => ({ ...RULES, observedAtMs: clock.ms }),
					readGame: async () => market,
					wallNow: () => clock.ms,
					logger: silent,
					...noTimers,
				});
				feedRef = feed;
				books.emit({
					...top(TOKEN_A, 0.45, 0.46),
					book: {
						...required(top(TOKEN_A, 0.45, 0.46).book),
						observedAtMs: clock.ms,
					},
					observedAtMs: clock.ms,
				});
				books.emit({
					...top(TOKEN_B, 0.54, 0.55),
					book: {
						...required(top(TOKEN_B, 0.54, 0.55).book),
						observedAtMs: clock.ms,
					},
					observedAtMs: clock.ms,
				});
				return feed;
			},
			startJob: (assignment, _facts, initialBatch) => {
				started.push(assignment.conditionId);
				admittedFence = () => initialBatch.allowsDispatch();
				return { state: () => "resting", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: capture,
			now: () => clock.ms,
			monotonicNow: () => clock.ms,
			setTimeout: (() => 0) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
		await lane.setExecution(true);
		await settle();
		expect(lines.filter((l) => l.phase === "entry_ready")).toHaveLength(1);

		// Two 12s game polls (24s total) with zero WS book frames: stays ready.
		for (const nextMs of [BASE_NOW + 12_000, BASE_NOW + 24_000]) {
			clock.ms = nextMs;
			await feedRef?.refresh();
		}
		expect(lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual([]);

		// At t+30s (still before startMs), Gamma flips period="Live", ended=false while WS book is 30s quiet.
		clock.ms = BASE_NOW + 30_000;
		required(market.state).period = "Live";
		required(market.state).ended = false;
		await feedRef?.refresh();
		expect(started).toEqual(["0xquiet-live"]);
		expect(admittedFence?.()).toBe(true);
		expect(lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual([]);

		// Planner still refuses quoting on the 30s-old quiet book until fresh WS frames arrive.
		const decide = createMarketMakerDecider({
			assignment: marketMakerAssignment(LANE, "0xquiet-live", TOKENS, false),
			targetId: marketMakerTargetId("0xquiet-live"),
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: "f".repeat(40),
			facts: required(feedRef),
			readMarketExposure: async () => [],
			now: () => clock.ms,
		});
		const blockedPlan = await decide({
			nowMs: clock.ms,
			correlationId: "session-quiet:1",
			trigger: { reason: "session_start", observedAtMs: clock.ms },
			ownOrders: [],
		});
		expect(blockedPlan).toMatchObject({
			status: "blocked",
			reason: "stale_facts",
			detail: "book age_ms=30000/30000 stale_after_ms=5000",
		});

		// Once live WS book ticks arrive within firstEntryWindowMs, planner quotes cleanly and fence stays open.
		clock.ms += 2_000;
		for (const [tokenId, bid, ask] of [
			[TOKEN_A, 0.45, 0.46],
			[TOKEN_B, 0.54, 0.55],
		] as const) {
			books.emit({
				...top(tokenId, bid, ask),
				book: {
					...required(top(tokenId, bid, ask).book),
					observedAtMs: clock.ms,
				},
				observedAtMs: clock.ms,
			});
		}
		expect(admittedFence?.()).toBe(true);
		const quotedPlan = await decide({
			nowMs: clock.ms,
			correlationId: "session-quiet:2",
			trigger: { reason: "book_change", observedAtMs: clock.ms },
			ownOrders: [],
		});
		expect(quotedPlan.reason).toBe("quoted");
		expect(quotedPlan.orders).toHaveLength(2);
		await lane.stop();
	});

	it("propagates assignment.requiresLivePeriod and endedConfirmed through createMarketMakerFactsFeed when readGame returns sportTag=null (bug.5144, bug.5163)", async () => {
		const startMs = NOW + 10 * 60_000;
		const books = bookSource();
		const soccerAssignment = marketMakerAssignment(
			{
				...LANE,
				market: { kind: "ranked_universe", liveSlots: 1, paperSlots: 0 },
			},
			"0xsoc-early-feed",
			[
				{ tokenId: TOKEN_A, outcome: "TeamA" },
				{ tokenId: TOKEN_B, outcome: "TeamB" },
			],
			true,
		);
		const feed = createMarketMakerFactsFeed({
			assignment: soccerAssignment,
			books,
			readMetadata: async () => RULES,
			readGame: async (conditionId) => ({
				conditionId,
				marketSlug: "epl-ars-che-ml",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				endDate: new Date(startMs + 7_200_000).toISOString(),
				eventId: "evt-soc",
				eventSlug: "epl-ars-che-2026-12-15",
				tokens: soccerAssignment.tokens,
				volumeUsd: 50_000,
				tickSize: 0.01,
				sportTag: null,
				lifecyclePhase: "live",
				openingLive: true,
				outcomePrices: [0.45, 0.55],
				bestBid: 0.45,
				bestAsk: 0.46,
				liquidityUsd: 10_000,
				negRisk: false,
				outcomeCount: 2,
				state: {
					teams: [],
					period: "1H",
					ended: false,
					score: null,
					startedAt: new Date(startMs).toISOString(),
					finishedAt: null,
					sport: "epl",
				},
			}),
			wallNow: () => NOW - 500,
			logger: silent,
			...noTimers,
		});
		books.emit(top(TOKEN_A, 0.45, 0.46));
		books.emit(top(TOKEN_B, 0.54, 0.55));
		await feed.refresh();
		const facts = feed.current();
		expect(facts?.game).toMatchObject({
			period: "1H",
			ended: false,
			endedConfirmed: true,
			lifecyclePhase: "live",
			requiresLivePeriod: true,
			openingLive: true,
		});
		const decider = createMarketMakerDecider({
			assignment: soccerAssignment,
			targetId: marketMakerTargetId(soccerAssignment.conditionId),
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: "f".repeat(40),
			facts: feed,
			readMarketExposure: async () => [],
			now: () => NOW,
		});
		const decision = await decider(decideInput);
		expect(decision.reason).toBe("quoted");
		expect(decision.orders).toHaveLength(2);
		feed.stop();
	});

	it("wakes facts subscribers and logs ended_confirmed when ended transitions null to false with unchanged startedAt and period (bug.5144)", async () => {
		const startMs = NOW + 10 * 60_000;
		let ended: boolean | null = null;
		let nowMs = NOW - 500;
		const books = bookSource();
		const infos: Array<Record<string, unknown>> = [];
		const logger = {
			...silent,
			info(fields: unknown) {
				if (fields && typeof fields === "object") {
					infos.push(fields as Record<string, unknown>);
				}
			},
			child() {
				return logger;
			},
		};
		const feed = createMarketMakerFactsFeed({
			assignment: marketMakerAssignment(
				{
					...LANE,
					market: { kind: "ranked_universe", liveSlots: 1, paperSlots: 0 },
				},
				"0xcric-ended-confirm",
				[
					{ tokenId: TOKEN_A, outcome: "TeamA" },
					{ tokenId: TOKEN_B, outcome: "TeamB" },
				],
			),
			books,
			readMetadata: async () => RULES,
			readGame: async () => ({
				teams: [],
				period: "Live",
				ended,
				score: null,
				startedAt: new Date(startMs).toISOString(),
				finishedAt: null,
				sport: "cric",
			}),
			wallNow: () => nowMs,
			logger,
			...noTimers,
		});
		const wakes: number[] = [];
		const unsub = feed.subscribe((at) => wakes.push(at));
		books.emit(top(TOKEN_A, 0.45, 0.46));
		books.emit(top(TOKEN_B, 0.54, 0.55));
		await feed.refresh();
		expect(feed.current()?.game).toMatchObject({
			period: "Live",
			ended: false,
		});
		expect(feed.current()?.game?.endedConfirmed).toBeUndefined();
		const wakesBefore = wakes.length;

		ended = false;
		nowMs = NOW;
		await feed.refresh();
		expect(wakes.slice(wakesBefore)).toEqual([NOW]);
		expect(feed.current()?.game?.endedConfirmed).toBe(true);
		expect(
			infos.filter((entry) => entry.phase === "game_state").at(-1),
		).toMatchObject({
			phase: "game_state",
			ended: false,
			ended_confirmed: true,
			period: "Live",
		});
		unsub();
		feed.stop();
	});
});

describe("prepare() start-time horizon ordering (bug.5145)", () => {
	const PROD_NOW = Date.parse("2026-12-15T10:00:30Z");
	const NINE_HOURS_MS = 9 * 3_600_000;

	const advanceWithPolls = async (
		h: ReturnType<typeof allSportsHarness>,
		targetMs: number,
	) => {
		while (h.clock.ms + 10_000 < targetMs) {
			h.advanceTo(h.clock.ms + 10_000);
			await h.poll();
		}
		h.advanceTo(targetMs);
	};

	it("prioritizes imminent non-soccer games ahead of 20 distant hours-away soccer markets and enters at tipoff", async () => {
		const imminent = [
			{
				conditionId: "0xatp-imminent",
				eventSlug: "nfl-sinner-alc-2026-12-15",
				sportTag: "nfl",
				startMs: Date.parse("2026-12-15T10:15:00Z"),
				endMs: Date.parse("2026-12-15T10:15:00Z") + 7 * 86_400_000,
				period: null,
				volumeUsd: 5_000,
			},
			{
				conditionId: "0xcs2-imminent",
				eventSlug: "nhl-navi-faze-2026-12-15",
				sportTag: "nhl",
				startMs: Date.parse("2026-12-15T10:15:00Z"),
				period: null,
				volumeUsd: 5_000,
			},
			{
				conditionId: "0xdota2-soon",
				eventSlug: "mlb-ts-gg-2026-12-15",
				sportTag: "mlb",
				startMs: Date.parse("2026-12-15T10:30:00Z"),
				period: null,
				volumeUsd: 5_000,
			},
			{
				conditionId: "0xcricbbl-soon",
				eventSlug: "cbb-sys-mel-2026-12-15",
				sportTag: "cbb",
				startMs: Date.parse("2026-12-15T11:00:00Z"),
				endMs: Date.parse("2026-12-15T11:00:00Z") + 7 * 86_400_000,
				period: "Scheduled",
				volumeUsd: 5_000,
			},
			{
				conditionId: "0xbkkbl-soon",
				eventSlug: "cfb-kt-sk-2026-12-15",
				sportTag: "cfb",
				startMs: Date.parse("2026-12-15T11:30:00Z"),
				endMs: Date.parse("2026-12-15T11:30:00Z") + 7 * 86_400_000,
				period: null,
				volumeUsd: 5_000,
			},
		];
		const distantSoccer = Array.from({ length: 20 }, (_, i) => ({
			conditionId: `0xsoc-far-${String(i).padStart(2, "0")}`,
			eventSlug: `epl-team${i}-opp${i}-2026-12-15`,
			sportTag: "soccer",
			sportsMarketType: i % 2 === 0 ? "moneyline" : "spreads",
			startMs: Date.parse("2026-12-15T14:50:00Z") + i * 10 * 60_000,
			period: "NS",
			volumeUsd: 50_000 + i * 1_000,
		}));

		const h = allSportsHarness({
			nowMs: PROD_NOW,
			observationSlots: 20,
			liveSlots: 20,
			lookaheadMs: NINE_HOURS_MS,
			markets: [...distantSoccer, ...imminent],
		});
		await h.prepare();

		const observed = new Set(h.observed());
		expect(observed.size).toBe(20);
		for (const item of imminent) {
			expect(observed.has(item.conditionId)).toBe(true);
		}
		// Spare 15 observation slots fill with the top-ranked distant soccer markets.
		expect(
			[...observed].filter((id) => id.startsWith("0xsoc-far-")),
		).toHaveLength(15);

		// Imminent ATP and CS2 games stay armed across 10s game polls and enter live at 10:15:00Z.
		await advanceWithPolls(h, Date.parse("2026-12-15T10:15:00Z"));
		required(
			h.candidates.find((c) => c.conditionId === "0xatp-imminent"),
		).state.period = "S1";
		await h.poll("0xatp-imminent");
		await h.poll("0xcs2-imminent");
		expect(h.started).toEqual(["0xatp-imminent", "0xcs2-imminent"]);
		await h.lane.stop();
	});

	it("never evicts already-prepared imminent or delayed candidates when distant higher-prior games appear, while new imminent games evict distant ones", async () => {
		const visibleIds = new Set(["0xatp-delayed", "0xcs2-near", "0xdota-mid"]);
		const markets = [
			{
				conditionId: "0xatp-delayed",
				eventSlug: "nfl-a-b-2026-12-15",
				sportTag: "nfl",
				startMs: Date.parse("2026-12-15T10:02:00Z"),
				period: "Scheduled",
				volumeUsd: 5_000,
			},
			{
				conditionId: "0xcs2-near",
				eventSlug: "nhl-a-b-2026-12-15",
				sportTag: "nhl",
				startMs: Date.parse("2026-12-15T10:10:00Z"),
				period: null,
				volumeUsd: 5_000,
			},
			{
				conditionId: "0xdota-mid",
				eventSlug: "mlb-a-b-2026-12-15",
				sportTag: "mlb",
				startMs: Date.parse("2026-12-15T10:20:00Z"),
				period: null,
				volumeUsd: 5_000,
			},
			{
				conditionId: "0xwta-new-imminent",
				eventSlug: "cbb-a-b-2026-12-15",
				sportTag: "cbb",
				startMs: Date.parse("2026-12-15T10:12:00Z"),
				period: null,
				volumeUsd: 5_000,
			},
			...Array.from({ length: 5 }, (_, i) => ({
				conditionId: `0xsoc-8h-${i}`,
				eventSlug: `ucl-team${i}-opp${i}-2026-12-15`,
				sportTag: "soccer",
				sportsMarketType: "moneyline",
				startMs: Date.parse("2026-12-15T18:00:00Z") + i * 60_000,
				period: "NS",
				volumeUsd: 100_000 + i * 1_000,
			})),
		];
		const h = allSportsHarness({
			nowMs: Date.parse("2026-12-15T10:00:00Z"),
			observationSlots: 4,
			liveSlots: 4,
			lookaheadMs: NINE_HOURS_MS,
			visibleIds,
			markets,
		});
		await h.prepare();
		expect(h.observed().sort()).toEqual([
			"0xatp-delayed",
			"0xcs2-near",
			"0xdota-mid",
		]);

		// Advance past 0xatp-delayed scheduled start (kept armed in bucket 0) and reveal distant soccer.
		h.advanceTo(Date.parse("2026-12-15T10:02:30Z"));
		for (let i = 0; i < 5; i++) visibleIds.add(`0xsoc-8h-${i}`);
		await h.run();
		expect(h.observed()).toEqual(
			expect.arrayContaining(["0xatp-delayed", "0xcs2-near", "0xdota-mid"]),
		);
		expect(h.observed()).toHaveLength(4);
		expect(h.lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual(
			[],
		);

		// New imminent WTA market in bucket 0 evicts the distant 18:00Z soccer candidate.
		visibleIds.add("0xwta-new-imminent");
		await h.run();
		expect(h.observed().sort()).toEqual([
			"0xatp-delayed",
			"0xcs2-near",
			"0xdota-mid",
			"0xwta-new-imminent",
		]);
		await h.lane.stop();
	});

	it("keeps rankMarkets quality order inside the same 15m wave, enforces Option B, and preserves live rank telemetry", async () => {
		const h = allSportsHarness({
			nowMs: PROD_NOW,
			observationSlots: 1,
			liveSlots: 1,
			lookaheadMs: NINE_HOURS_MS,
			markets: [
				{
					conditionId: "0xalready-live-atp",
					eventSlug: "nfl-live-2026-12-15",
					sportTag: "nfl",
					startMs: PROD_NOW - 60_000,
					period: "S1",
					volumeUsd: 5_000,
				},
				{
					conditionId: "0xwave-atp",
					eventSlug: "nfl-wave-2026-12-15",
					sportTag: "nfl",
					startMs: PROD_NOW + 5 * 60_000,
					period: null,
					volumeUsd: 5_000,
				},
				{
					conditionId: "0xwave-soccer",
					eventSlug: "epl-wave-2026-12-15",
					sportTag: "soccer",
					sportsMarketType: "moneyline",
					startMs: PROD_NOW + 10 * 60_000,
					period: "NS",
					volumeUsd: 5_000,
				},
			],
		});
		await h.prepare();
		// Same 15m bucket: soccer (+6.43) beats nfl (-1.00); already-live market is never prepared (Option B).
		expect(h.observed()).toEqual(["0xwave-soccer"]);
		expect(h.observed()).not.toContain("0xalready-live-atp");
		const rankLines = h.lines.filter(
			(l) =>
				l.event === "poly.market_maker.rank" &&
				l.ranker_version === "market-ranker/v1",
		);
		expect(rankLines).toHaveLength(1);
		expect(rankLines[0]).toMatchObject({
			eligible: 1,
			chosen: [expect.objectContaining({ condition_id: "0xalready-live-atp" })],
		});
		await h.lane.stop();
	});
});

describe("delayed-start period=null grace window for period-gated sports (bug.5149)", () => {
	const pollEvery10sTo = async (
		h: ReturnType<typeof allSportsHarness>,
		targetMs: number,
		ids?: readonly string[],
	) => {
		while (h.clock.ms < targetMs) {
			h.clock.ms = Math.min(h.clock.ms + 10_000, targetMs);
			if (ids) {
				for (const id of ids) await h.poll(id);
			} else {
				await h.poll();
			}
		}
	};

	it("exports the 30-minute delayed-start null-period grace constant", () => {
		expect(MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS).toBe(30 * 60_000);
	});

	it("preserves armed period-gated readiness across delayed period=null -> 1H at +2m and +29m while refusing entry on period=null", async () => {
		const startMs = BASE_NOW + 30_000;
		const h = allSportsHarness({
			markets: [
				{
					conditionId: "0xsoc-delay-2m",
					eventSlug: "egy1-wds-ccc-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
					ended: false,
				},
				{
					conditionId: "0xsoc-delay-29m",
					eventSlug: "cdr-car-sev-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
					ended: false,
				},
			],
		});
		await h.prepare();
		expect(h.observed().sort()).toEqual(["0xsoc-delay-29m", "0xsoc-delay-2m"]);
		expect(h.lines.filter((l) => l.phase === "entry_ready")).toHaveLength(2);

		// Poll through +2m past startMs with period=null: must NOT enter on null, must NOT lose readiness.
		await pollEvery10sTo(h, startMs + 2 * 60_000);
		expect(h.started).toEqual([]);
		expect(h.lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual(
			[],
		);

		// First match flips null -> 1H (ended=false) at +2m (+10s poll) and enters cleanly.
		h.clock.ms += 10_000;
		required(h.candidates[0]).state.period = "1H";
		await h.poll("0xsoc-delay-2m");
		expect(h.started).toEqual(["0xsoc-delay-2m"]);
		expect(h.fences.get("0xsoc-delay-2m")?.()).toBe(true);

		// Second match remains period=null, ended=false through +29m without losing readiness.
		await pollEvery10sTo(h, startMs + 29 * 60_000, ["0xsoc-delay-29m"]);
		expect(h.started).toEqual(["0xsoc-delay-2m"]);
		expect(h.lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual(
			[],
		);

		// Second match flips null -> 1H (ended=false) at +29m and enters cleanly.
		h.clock.ms += 10_000;
		required(h.candidates[1]).state.period = "1H";
		await h.poll("0xsoc-delay-29m");
		expect(h.started).toEqual(["0xsoc-delay-2m", "0xsoc-delay-29m"]);
		expect(h.fences.get("0xsoc-delay-29m")?.()).toBe(true);
		expect(h.lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual(
			[],
		);
		await h.lane.stop();
	});

	it("never arms or re-arms at >= startMs, preserves armed Gamma ended=null grace until 1H+ended=false, and drops readiness immediately on HT/2H, ended=true, and >30m period=null", async () => {
		const startMs = BASE_NOW + 30_000;
		const visibleIds = new Set([
			"0xsoc-ht-drop",
			"0xsoc-2h-drop",
			"0xsoc-ended-null",
			"0xsoc-ended-true",
			"0xsoc-over-30m",
		]);
		const h = allSportsHarness({
			visibleIds,
			markets: [
				{
					conditionId: "0xsoc-ht-drop",
					eventSlug: "epl-ht-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
					ended: false,
				},
				{
					conditionId: "0xsoc-2h-drop",
					eventSlug: "epl-2h-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
					ended: false,
				},
				{
					conditionId: "0xsoc-ended-null",
					eventSlug: "epl-endnull-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
					ended: false,
				},
				{
					conditionId: "0xsoc-ended-true",
					eventSlug: "epl-endtrue-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
					ended: false,
				},
				{
					conditionId: "0xsoc-over-30m",
					eventSlug: "epl-over30-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
					ended: false,
				},
				{
					conditionId: "0xsoc-unarmed-post",
					eventSlug: "epl-late-null-2026-12-15",
					sportTag: "soccer",
					startMs,
					period: null,
					ended: false,
				},
			],
		});
		await h.prepare();
		expect(h.observed().sort()).toEqual([
			"0xsoc-2h-drop",
			"0xsoc-ended-null",
			"0xsoc-ended-true",
			"0xsoc-ht-drop",
			"0xsoc-over-30m",
		]);

		// Advance to +60s inside grace and verify each refusal trigger drops readiness immediately.
		await pollEvery10sTo(h, startMs + 60_000, [
			"0xsoc-ht-drop",
			"0xsoc-2h-drop",
			"0xsoc-ended-null",
			"0xsoc-ended-true",
			"0xsoc-over-30m",
		]);
		// Reveal 0xsoc-unarmed-post only at >= startMs: prepare() cannot arm it.
		visibleIds.add("0xsoc-unarmed-post");
		await h.run();
		expect(h.observed()).not.toContain("0xsoc-unarmed-post");

		h.clock.ms += 10_000;
		required(h.candidates[0]).state.period = "HT";
		required(h.candidates[1]).state.period = "2H";
		required(h.candidates[2]).state.ended = null;
		required(h.candidates[3]).state.ended = true;
		for (const id of [
			"0xsoc-ht-drop",
			"0xsoc-2h-drop",
			"0xsoc-ended-null",
			"0xsoc-ended-true",
			"0xsoc-over-30m",
		]) {
			await h.poll(id);
		}
		expect(h.lines).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xsoc-ht-drop",
					reason: "not_live_at_start",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xsoc-2h-drop",
					reason: "not_live_at_start",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xsoc-ended-true",
					reason: "game_ended",
				}),
			]),
		);
		// ended=null on period=null inside 30m preserves armed readiness (real Gamma pre-live omits ended).
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					l.condition_id === "0xsoc-ended-null",
			),
		).toEqual([]);
		// Post-start dropped rows are discarded immediately from prepared instead of lingering as zombies.
		expect(h.observed()).not.toContain("0xsoc-ht-drop");
		expect(h.observed()).not.toContain("0xsoc-2h-drop");
		expect(h.observed()).not.toContain("0xsoc-ended-true");

		// Even if 1H+ended=null arrives, entry stays refused; once 1H+ended=false arrives, ONLY the preserved witness enters.
		h.clock.ms += 10_000;
		required(h.candidates[0]).state.period = "1H";
		required(h.candidates[1]).state.period = "1H";
		required(h.candidates[2]).state.period = "1H";
		required(h.candidates[3]).state.ended = false;
		required(h.candidates[3]).state.period = "1H";
		await h.poll("0xsoc-ended-null");
		expect(h.started).toEqual([]);

		h.clock.ms += 10_000;
		required(h.candidates[2]).state.ended = false;
		for (const id of [
			"0xsoc-ht-drop",
			"0xsoc-2h-drop",
			"0xsoc-ended-null",
			"0xsoc-ended-true",
			"0xsoc-over-30m",
		]) {
			await h.poll(id);
		}
		expect(h.started).toEqual(["0xsoc-ended-null"]);

		// 0xsoc-over-30m survives exactly up to +30m, then drops at +30m+1s with live_period_missing_at_start.
		await pollEvery10sTo(h, startMs + 30 * 60_000, ["0xsoc-over-30m"]);
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					l.condition_id === "0xsoc-over-30m",
			),
		).toEqual([]);

		h.clock.ms = startMs + 30 * 60_000 + 1_000;
		await h.poll("0xsoc-over-30m");
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					l.condition_id === "0xsoc-over-30m",
			),
		).toEqual([
			expect.objectContaining({
				phase: "entry_readiness_lost",
				condition_id: "0xsoc-over-30m",
				reason: "live_period_missing_at_start",
			}),
		]);
		expect(h.observed()).not.toContain("0xsoc-over-30m");

		h.clock.ms += 5_000;
		required(h.candidates[4]).state.period = "1H";
		await h.poll("0xsoc-over-30m");
		expect(h.started).toEqual(["0xsoc-ended-null"]);
		await h.lane.stop();
	});

	it("drops readiness immediately during the 30m grace window on unhealthy books or >2x poll gap", async () => {
		const startMs = BASE_NOW + 30_000;
		const clock = { ms: BASE_NOW };
		const callbacks = new Map<string, () => void>();
		const bookCallbacks = new Map<string, () => void>();
		const qualityByCondition = new Map<
			string,
			Record<string, "disconnected" | null>
		>();
		const started: string[] = [];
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
		const candidates: MarketMakerGameMarket[] = [
			{
				conditionId: "0xsoc-bad-book",
				eventId: "evt-bad-book",
				eventSlug: "epl-badbook-2026-12-15",
				marketSlug: "epl-badbook-ml",
				sportTag: "soccer",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				tokens: TOKENS,
				tickSize: 0.01,
				outcomeCount: 2,
				liquidityUsd: 15_000,
				bestBid: 0.48,
				bestAsk: 0.5,
				volumeUsd: 10_000,
				endDate: new Date(startMs + 6 * 3_600_000).toISOString(),
				state: {
					teams: [],
					period: null,
					ended: false,
					score: null,
					startedAt: new Date(startMs).toISOString(),
					finishedAt: null,
					sport: "soccer",
				},
			},
			{
				conditionId: "0xsoc-poll-gap",
				eventId: "evt-poll-gap",
				eventSlug: "epl-pollgap-2026-12-15",
				marketSlug: "epl-pollgap-ml",
				sportTag: "soccer",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				tokens: TOKENS,
				tickSize: 0.01,
				outcomeCount: 2,
				liquidityUsd: 15_000,
				bestBid: 0.48,
				bestAsk: 0.5,
				volumeUsd: 10_000,
				endDate: new Date(startMs + 6 * 3_600_000).toISOString(),
				state: {
					teams: [],
					period: null,
					ended: false,
					score: null,
					startedAt: new Date(startMs).toISOString(),
					finishedAt: null,
					sport: "soccer",
				},
			},
		];
		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				market: { kind: "ranked_universe", liveSlots: 2, paperSlots: 0 },
				maxMarkets: 2,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 2 },
			},
			listGameMarkets: async () =>
				candidates.map((c) => withNormalizedLifecycle(c, clock.ms)),
			listUniverse: async () => ({
				markets: candidates.map((c) => withNormalizedLifecycle(c, clock.ms)),
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			readConditionTokens: async () => TOKENS,
			createFeed: (assignment) => {
				const market = required(
					candidates.find((c) => c.conditionId === assignment.conditionId),
				);
				return {
					current: () => ({
						conditionId: assignment.conditionId,
						game: null,
						tokens: TOKENS.map((token) => ({
							...token,
							book: {
								...required(top(token.tokenId, 0.45, 0.5).book),
								observedAtMs: clock.ms,
							},
							metadata: { ...RULES, observedAtMs: clock.ms },
						})),
					}),
					gameObservation: () => ({
						market: withNormalizedLifecycle(market, clock.ms),
						observedAtMs: clock.ms,
					}),
					subscribe: (callback) => {
						bookCallbacks.set(assignment.conditionId, () => callback(clock.ms));
						return () => bookCallbacks.delete(assignment.conditionId);
					},
					subscribeGame: (callback) => {
						callbacks.set(assignment.conditionId, callback);
						return () => callbacks.delete(assignment.conditionId);
					},
					stop() {},
					refresh: async () => {},
					bookQuality: () =>
						qualityByCondition.get(assignment.conditionId) ?? {},
				};
			},
			startJob: (assignment) => {
				started.push(assignment.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: capture,
			now: () => clock.ms,
			monotonicNow: () => clock.ms,
			setTimeout: (() => 0) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
		await lane.setExecution(true);
		await settle();
		expect(lines.filter((l) => l.phase === "entry_ready")).toHaveLength(2);

		// Poll every 10s up to +60s inside grace.
		while (clock.ms < startMs + 60_000) {
			clock.ms = Math.min(clock.ms + 10_000, startMs + 60_000);
			bookCallbacks.get("0xsoc-bad-book")?.();
			bookCallbacks.get("0xsoc-poll-gap")?.();
			callbacks.get("0xsoc-bad-book")?.();
			callbacks.get("0xsoc-poll-gap")?.();
			await settle();
		}

		// 1) Disconnected book drops readiness immediately during grace.
		qualityByCondition.set("0xsoc-bad-book", {
			[TOKEN_A]: "disconnected",
			[TOKEN_B]: null,
		});
		clock.ms += 5_000;
		bookCallbacks.get("0xsoc-bad-book")?.();
		await settle();
		expect(lines).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xsoc-bad-book",
					reason: "book_disconnected",
				}),
			]),
		);

		// 2) >2x poll gap (>20_000ms) drops readiness immediately during grace.
		clock.ms += 25_000;
		callbacks.get("0xsoc-poll-gap")?.();
		await settle();
		expect(lines).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xsoc-poll-gap",
					reason: "game_poll_gap",
				}),
			]),
		);

		// Even if 1H arrives and books reconnect, neither can re-arm or enter.
		qualityByCondition.set("0xsoc-bad-book", {});
		required(candidates[0]?.state).period = "1H";
		required(candidates[1]?.state).period = "1H";
		clock.ms += 5_000;
		callbacks.get("0xsoc-bad-book")?.();
		callbacks.get("0xsoc-poll-gap")?.();
		await settle();
		expect(started).toEqual([]);
		await lane.stop();
	});
});

describe("kickoff transient book grace and bounded startedAt schedule drift (bug.5151)", () => {
	function kickoffHarness(opts: {
		readonly startMs?: number;
		readonly markets: ReadonlyArray<{
			readonly conditionId: string;
			readonly eventSlug: string;
			readonly sportTag: string;
			readonly startMs?: number;
			readonly period: string | null;
			readonly ended?: boolean | null;
			readonly acceptingOrders?: boolean;
		}>;
	}) {
		const baseStartMs = opts.startMs ?? BASE_NOW + 30_000;
		const clock = { ms: BASE_NOW };
		const callbacks = new Map<string, () => void>();
		const bookCallbacks = new Map<string, () => void>();
		const qualityByCondition = new Map<string, Record<string, string | null>>();
		const tokenOverrides = new Map<
			string,
			Array<{
				readonly tokenId: string;
				readonly outcome: string;
				readonly book: ReturnType<typeof top>["book"] | null;
				readonly metadata: MarketMakerTokenMetadata | null;
			}>
		>();
		const started: string[] = [];
		const fences = new Map<string, () => boolean>();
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
		const candidates = opts.markets.map((m) => {
			const sMs = m.startMs ?? baseStartMs;
			return {
				conditionId: m.conditionId,
				eventId: `evt-${m.conditionId}`,
				eventSlug: m.eventSlug,
				marketSlug: `${m.eventSlug}-ml`,
				sportTag: m.sportTag,
				sportsMarketType: "moneyline",
				acceptingOrders: m.acceptingOrders ?? true,
				closed: false,
				tokens: TOKENS,
				tickSize: 0.01,
				outcomeCount: 2,
				liquidityUsd: 15_000,
				bestBid: 0.48,
				bestAsk: 0.5,
				volumeUsd: 10_000,
				endDate: new Date(sMs + 6 * 3_600_000).toISOString(),
				state: {
					teams: [],
					period: m.period,
					ended: m.ended ?? false,
					score: null,
					startedAt: new Date(sMs).toISOString(),
					finishedAt: null,
					sport: m.sportTag,
				},
			};
		});
		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				market: {
					kind: "ranked_universe",
					liveSlots: candidates.length,
					paperSlots: 0,
				},
				maxMarkets: candidates.length,
				config: {
					...DEFAULT_MARKET_MAKER_CONFIG,
					observationSlots: candidates.length,
				},
			},
			listGameMarkets: async () => candidates,
			listUniverse: async () => ({
				markets: candidates,
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			readConditionTokens: async () => TOKENS,
			createFeed: (assignment) => {
				const market = required(
					candidates.find((c) => c.conditionId === assignment.conditionId),
				);
				return {
					current: () => ({
						conditionId: assignment.conditionId,
						game: null,
						tokens:
							tokenOverrides.get(assignment.conditionId) ??
							TOKENS.map((token) => ({
								...token,
								book: {
									...required(top(token.tokenId, 0.45, 0.5).book),
									observedAtMs: clock.ms,
								},
								metadata: { ...RULES, observedAtMs: clock.ms },
							})),
					}),
					gameObservation: () => ({ market, observedAtMs: clock.ms }),
					subscribe: (callback) => {
						bookCallbacks.set(assignment.conditionId, () => callback(clock.ms));
						return () => bookCallbacks.delete(assignment.conditionId);
					},
					subscribeGame: (callback) => {
						callbacks.set(assignment.conditionId, callback);
						return () => callbacks.delete(assignment.conditionId);
					},
					stop() {},
					refresh: async () => {},
					bookQuality: () =>
						qualityByCondition.get(assignment.conditionId) ?? {},
				};
			},
			startJob: (assignment, _facts, initialBatch) => {
				started.push(assignment.conditionId);
				fences.set(assignment.conditionId, () => initialBatch.allowsDispatch());
				return { state: () => "resting", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: capture,
			now: () => clock.ms,
			monotonicNow: () => clock.ms,
			setTimeout: (() => 0) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
		const pollEvery10sTo = async (
			targetMs: number,
			ids: readonly string[] = candidates.map((c) => c.conditionId),
		) => {
			while (clock.ms < targetMs) {
				clock.ms = Math.min(clock.ms + 10_000, targetMs);
				for (const id of ids) {
					bookCallbacks.get(id)?.();
					callbacks.get(id)?.();
				}
				await settle();
			}
		};
		return {
			lane,
			clock,
			candidates,
			callbacks,
			bookCallbacks,
			qualityByCondition,
			tokenOverrides,
			started,
			fences,
			lines,
			settle,
			pollEvery10sTo,
		};
	}

	it("exports MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS and MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS", () => {
		expect([...MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS].sort()).toEqual([
			"book_empty",
			"book_missing",
			"book_no_snapshot",
			"book_one_sided",
			"book_unavailable",
		]);
		expect(MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS).toBe(2 * 60 * 60_000);
	});

	it("preserves armed witnesses across kickoff book_one_sided and book_no_snapshot flushes and enters cleanly on two-sided return", async () => {
		const startMs = BASE_NOW + 30_000;
		const h = kickoffHarness({
			startMs,
			markets: [
				{
					conditionId: "0xatp-flush",
					eventSlug: "nfl-lor-ganesan-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xsoc-flush",
					eventSlug: "epl-ars-che-2026-12-15",
					sportTag: "soccer",
					period: "NS",
					ended: false,
				},
				{
					conditionId: "0xitf-nosnap",
					eventSlug: "mlb-a-b-2026-12-15",
					sportTag: "mlb",
					period: null,
					ended: false,
				},
			],
		});
		await h.lane.setExecution(true);
		await h.settle();
		expect(h.lines.filter((l) => l.phase === "entry_ready")).toHaveLength(3);

		// Poll up to startMs - 10s so gameGapLimitMs (20s) stays healthy across kickoff.
		await h.pollEvery10sTo(startMs - 10_000);

		// At kickoff, books flush one-sided / no_snapshot and game flips live (S1 / 1H).
		h.clock.ms = startMs;
		h.qualityByCondition.set("0xatp-flush", { [TOKEN_A]: "one_sided" });
		h.qualityByCondition.set("0xsoc-flush", { [TOKEN_A]: "one_sided" });
		h.qualityByCondition.set("0xitf-nosnap", { [TOKEN_B]: "no_snapshot" });
		required(h.candidates[0]).state.period = "S1";
		required(h.candidates[1]).state.period = "1H";
		required(h.candidates[2]).state.period = "S1";

		// Fire both WS book callbacks (unsubFacts) and game poll (observe).
		for (const id of ["0xatp-flush", "0xsoc-flush", "0xitf-nosnap"]) {
			h.bookCallbacks.get(id)?.();
			h.callbacks.get(id)?.();
		}
		await h.settle();

		// Must NOT lose readiness and must NOT enter while books are one-sided / no_snapshot.
		expect(h.started).toEqual([]);
		expect(h.lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual(
			[],
		);

		// Additional 10s poll while still flushed still refuses entry and preserves readiness.
		h.clock.ms += 10_000;
		for (const id of ["0xatp-flush", "0xsoc-flush", "0xitf-nosnap"]) {
			h.callbacks.get(id)?.();
		}
		await h.settle();
		expect(h.started).toEqual([]);
		expect(h.lines.filter((l) => l.phase === "entry_readiness_lost")).toEqual(
			[],
		);

		// Coherent two-sided books return -> next game observation transitions all three cleanly.
		h.clock.ms += 10_000;
		h.qualityByCondition.set("0xatp-flush", {});
		h.qualityByCondition.set("0xsoc-flush", {});
		h.qualityByCondition.set("0xitf-nosnap", {});
		for (const id of ["0xatp-flush", "0xsoc-flush", "0xitf-nosnap"]) {
			h.bookCallbacks.get(id)?.();
			h.callbacks.get(id)?.();
		}
		await h.settle();
		expect(h.started.sort()).toEqual([
			"0xatp-flush",
			"0xitf-nosnap",
			"0xsoc-flush",
		]);
		for (const id of h.started) {
			expect(h.fences.get(id)?.()).toBe(true);
		}
		await h.lane.stop();
	});

	it("never arms pre-start on one-sided/missing book and drops transient flush past 30m or immediately on structural/safety failures", async () => {
		const startMs = BASE_NOW + 30_000;
		const h = kickoffHarness({
			startMs,
			markets: [
				{
					conditionId: "0xpre-onesided",
					eventSlug: "nfl-pre-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xover-30m-flush",
					eventSlug: "nfl-over30-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xcrossed-drop",
					eventSlug: "nfl-crossed-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xskew-drop",
					eventSlug: "nfl-skew-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xnotaccept-drop",
					eventSlug: "nfl-notaccept-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xmeta-stale-drop",
					eventSlug: "nfl-metastale-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xsym-tok1-crossed",
					eventSlug: "nfl-sym-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xtoken-mismatch",
					eventSlug: "nfl-tokmis-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xtick-mismatch",
					eventSlug: "nfl-tickmis-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
			],
		});
		// Pre-start 0xpre-onesided has one_sided book at initial prepare() -> must NOT arm.
		h.qualityByCondition.set("0xpre-onesided", { [TOKEN_A]: "one_sided" });
		await h.lane.setExecution(true);
		await h.settle();
		expect(
			h.lines
				.filter((l) => l.phase === "entry_ready")
				.map((l) => l.condition_id),
		).not.toContain("0xpre-onesided");

		// Poll pre-start to startMs - 10s, then enter kickoff with transient book_one_sided flush on all armed markets.
		const armedIds = [
			"0xover-30m-flush",
			"0xcrossed-drop",
			"0xskew-drop",
			"0xnotaccept-drop",
			"0xmeta-stale-drop",
			"0xsym-tok1-crossed",
			"0xtoken-mismatch",
			"0xtick-mismatch",
		] as const;
		await h.pollEvery10sTo(startMs - 10_000, armedIds);
		h.clock.ms = startMs;
		h.qualityByCondition.set("0xpre-onesided", {});
		required(h.candidates[0]).state.period = "S1";
		h.bookCallbacks.get("0xpre-onesided")?.();
		h.callbacks.get("0xpre-onesided")?.();
		for (const id of armedIds) {
			h.qualityByCondition.set(id, { [TOKEN_A]: "one_sided" });
			h.bookCallbacks.get(id)?.();
			h.callbacks.get(id)?.();
		}
		await h.settle();
		expect(h.started).not.toContain("0xpre-onesided");
		expect(h.started).toEqual([]);

		// Clear transient flush on the 7 drop-test candidates and inject each structural/safety failure at startMs + 10s.
		h.clock.ms = startMs + 10_000;
		for (const id of armedIds) {
			if (id !== "0xover-30m-flush") h.qualityByCondition.set(id, {});
		}
		h.tokenOverrides.set("0xcrossed-drop", [
			{
				...TOKENS[0],
				book: {
					...required(top(TOKEN_A, 0.55, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, observedAtMs: h.clock.ms },
			},
			{
				...TOKENS[1],
				book: {
					...required(top(TOKEN_B, 0.45, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, observedAtMs: h.clock.ms },
			},
		]);
		h.tokenOverrides.set("0xskew-drop", [
			{
				...TOKENS[0],
				book: {
					...required(top(TOKEN_A, 0.45, 0.5).book),
					observedAtMs: h.clock.ms + 5_000,
				},
				metadata: { ...RULES, observedAtMs: h.clock.ms },
			},
			{
				...TOKENS[1],
				book: {
					...required(top(TOKEN_B, 0.45, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, observedAtMs: h.clock.ms },
			},
		]);
		required(h.candidates[4]).acceptingOrders = false;
		h.tokenOverrides.set("0xmeta-stale-drop", [
			{
				...TOKENS[0],
				book: {
					...required(top(TOKEN_A, 0.45, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, observedAtMs: h.clock.ms - 600_001 },
			},
			{
				...TOKENS[1],
				book: {
					...required(top(TOKEN_B, 0.45, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, observedAtMs: h.clock.ms },
			},
		]);
		h.qualityByCondition.set("0xsym-tok1-crossed", {
			[TOKEN_A]: "one_sided",
			[TOKEN_B]: "crossed",
		});
		h.tokenOverrides.set("0xtoken-mismatch", [
			{
				tokenId: "9999",
				outcome: "TeamA",
				book: {
					...required(top(TOKEN_A, 0.45, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, observedAtMs: h.clock.ms },
			},
			{
				...TOKENS[1],
				book: {
					...required(top(TOKEN_B, 0.45, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, observedAtMs: h.clock.ms },
			},
		]);
		h.tokenOverrides.set("0xtick-mismatch", [
			{
				...TOKENS[0],
				book: {
					...required(top(TOKEN_A, 0.45, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, tickSize: 0.01, observedAtMs: h.clock.ms },
			},
			{
				...TOKENS[1],
				book: {
					...required(top(TOKEN_B, 0.45, 0.5).book),
					observedAtMs: h.clock.ms,
				},
				metadata: { ...RULES, tickSize: 0.001, observedAtMs: h.clock.ms },
			},
		]);
		h.qualityByCondition.set("0xover-30m-flush", { [TOKEN_A]: "one_sided" });
		for (const id of [
			"0xover-30m-flush",
			"0xcrossed-drop",
			"0xskew-drop",
			"0xnotaccept-drop",
			"0xmeta-stale-drop",
			"0xsym-tok1-crossed",
			"0xtoken-mismatch",
			"0xtick-mismatch",
		]) {
			h.callbacks.get(id)?.();
		}
		await h.settle();

		expect(h.lines).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xcrossed-drop",
					reason: "book_crossed",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xskew-drop",
					reason: "book_clock_skew",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xnotaccept-drop",
					reason: "not_accepting_orders",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xmeta-stale-drop",
					reason: "metadata_stale",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xsym-tok1-crossed",
					reason: "book_crossed",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xtoken-mismatch",
					reason: "token_mismatch",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xtick-mismatch",
					reason: "tick_size_mismatch",
				}),
			]),
		);

		// 0xover-30m-flush stays ready up to +30m, then drops with book_one_sided once >30m.
		await h.pollEvery10sTo(startMs + 30 * 60_000, ["0xover-30m-flush"]);
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					l.condition_id === "0xover-30m-flush",
			),
		).toEqual([]);

		h.clock.ms = startMs + 30 * 60_000 + 1_000;
		h.callbacks.get("0xover-30m-flush")?.();
		await h.settle();
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					l.condition_id === "0xover-30m-flush",
			),
		).toEqual([
			expect.objectContaining({
				phase: "entry_readiness_lost",
				condition_id: "0xover-30m-flush",
				reason: "book_one_sided",
			}),
		]);

		// Recovery after >30m drop cannot enter.
		h.clock.ms += 5_000;
		h.qualityByCondition.set("0xover-30m-flush", {});
		required(h.candidates[1]).state.period = "S1";
		h.bookCallbacks.get("0xover-30m-flush")?.();
		h.callbacks.get("0xover-30m-flush")?.();
		await h.settle();
		expect(h.started).toEqual([]);
		await h.lane.stop();
	});

	it("tolerates +4m/-2m startedAt drift when identity/tokens match and rejects >2h, non-finite startedAt, or token mismatch", async () => {
		const startMs = BASE_NOW + 5 * 60_000;
		const h = kickoffHarness({
			startMs,
			markets: [
				{
					conditionId: "0xdrift-plus4m",
					eventSlug: "nfl-plus4m-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xdrift-minus2m",
					eventSlug: "nfl-minus2m-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xdrift-over2h",
					eventSlug: "nfl-over2h-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xdrift-invalid",
					eventSlug: "nfl-invalid-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xdrift-tokmismatch",
					eventSlug: "nfl-tokmismatch-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
			],
		});
		await h.lane.setExecution(true);
		await h.settle();
		expect(h.lines.filter((l) => l.phase === "entry_ready")).toHaveLength(5);

		// Apply +4m, -2m, >2h (+2h + 1ms), invalid startedAt, and token mismatch.
		h.clock.ms += 10_000;
		required(h.candidates[0]).state.startedAt = new Date(
			startMs + 4 * 60_000,
		).toISOString();
		required(h.candidates[1]).state.startedAt = new Date(
			startMs - 2 * 60_000,
		).toISOString();
		required(h.candidates[2]).state.startedAt = new Date(
			startMs + MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS + 1,
		).toISOString();
		required(h.candidates[3]).state.startedAt = "not-a-timestamp";
		required(h.candidates[4]).state.startedAt = new Date(
			startMs + 60_000,
		).toISOString();
		required(h.candidates[4]).tokens = [
			{ tokenId: "9999", outcome: "TeamA" },
			TOKENS[1],
		];

		for (const c of h.candidates) {
			h.callbacks.get(c.conditionId)?.();
		}
		await h.settle();

		expect(h.lines).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xdrift-over2h",
					reason: "market_identity_or_schedule_changed",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xdrift-invalid",
					reason: "market_identity_or_schedule_changed",
				}),
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xdrift-tokmismatch",
					reason: "market_identity_or_schedule_changed",
				}),
			]),
		);
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					(l.condition_id === "0xdrift-plus4m" ||
						l.condition_id === "0xdrift-minus2m"),
			),
		).toEqual([]);

		// Advance to -2m (3m from BASE_NOW): 0xdrift-minus2m enters at updated startMs, while 0xdrift-plus4m waits until +4m.
		await h.pollEvery10sTo(startMs - 2 * 60_000, [
			"0xdrift-plus4m",
			"0xdrift-minus2m",
		]);
		expect(h.started).toEqual(["0xdrift-minus2m"]);
		expect(h.fences.get("0xdrift-minus2m")?.()).toBe(true);

		// Advance to +4m (9m from BASE_NOW): 0xdrift-plus4m enters cleanly at updated startMs.
		await h.pollEvery10sTo(startMs + 4 * 60_000, ["0xdrift-plus4m"]);
		expect(h.started).toEqual(["0xdrift-minus2m", "0xdrift-plus4m"]);
		expect(h.fences.get("0xdrift-plus4m")?.()).toBe(true);
		await h.lane.stop();
	});

	it("evaluates witness lifecycle transitions cleanly via pure classifier and state machine", () => {
		const startMs = BASE_NOW + 60_000;
		const tokens = [
			{ tokenId: "tok-a", outcome: "Yes" },
			{ tokenId: "tok-b", outcome: "No" },
		] as const;
		const baseCandidate = {
			eventId: "evt-sm",
			eventSlug: "epl-a-b-2026-12-15",
			requiresLivePeriod: true,
			startMs,
			ready: false,
			tokens,
		};
		const makeMarket = (overrides?: {
			startedAt?: string;
			period?: string | null;
			ended?: boolean | null;
		}): MarketMakerGameMarket =>
			withNormalizedLifecycle({
				conditionId: "0xsm",
				question: "A vs B",
				slug: "a-b",
				eventId: "evt-sm",
				eventSlug: "epl-a-b-2026-12-15",
				sportTag: "soccer",
				requiresLivePeriod: true,
				closed: false,
				acceptingOrders: true,
				tokens: [...tokens],
				state: {
					id: "g-sm",
					startedAt: overrides?.startedAt ?? new Date(startMs).toISOString(),
					live: false,
					ended: overrides?.ended === undefined ? false : overrides.ended,
					period: overrides?.period === undefined ? "NS" : overrides.period,
					elapsed: null,
				},
			});

		// 1. Pre-start healthy unarmed -> armWitness=true; already-armed pre-start -> armWitness=false; unarmed one-sided -> dropped.
		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: baseCandidate,
				market: makeMarket({ period: "NS" }),
				observedAtMs: BASE_NOW,
				previousReadMs: null,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({ lifecycle: "pre_start", armWitness: true });

		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: { ...baseCandidate, ready: true },
				market: makeMarket({ period: "NS" }),
				observedAtMs: BASE_NOW + 10_000,
				previousReadMs: BASE_NOW,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({ lifecycle: "pre_start", armWitness: false });

		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: baseCandidate,
				market: makeMarket({ period: "NS" }),
				observedAtMs: BASE_NOW,
				previousReadMs: null,
				gameGapLimitMs: 120_000,
				factsFailure: { reason: "book_one_sided" },
			}),
		).toEqual({ lifecycle: "dropped", reason: "book_one_sided" });

		// 2. Armed witness + transient_book at kickoff + bounded schedule reconciliation -> delayed_start_grace with nextStartMs.
		const armedCandidate = { ...baseCandidate, ready: true };
		const shiftedStartMs = startMs + 5 * 60_000;
		const transientCondition = classifyObservationCondition({
			conditionId: "0xsm",
			candidate: armedCandidate,
			market: makeMarket({
				startedAt: new Date(shiftedStartMs).toISOString(),
				period: "1H",
			}),
			period: "1H",
			observedAtMs: startMs + 6 * 60_000,
			previousReadMs: startMs + 5 * 60_000 + 30_000,
			gameGapLimitMs: 120_000,
			factsFailure: { reason: "book_one_sided" },
		});
		expect(transientCondition).toEqual({
			kind: "transient_book",
			reason: "book_one_sided",
			nextStartMs: shiftedStartMs,
		});
		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: armedCandidate,
				market: makeMarket({
					startedAt: new Date(shiftedStartMs).toISOString(),
					period: "1H",
				}),
				observedAtMs: startMs + 6 * 60_000,
				previousReadMs: startMs + 5 * 60_000 + 30_000,
				gameGapLimitMs: 120_000,
				factsFailure: { reason: "book_one_sided" },
			}),
		).toEqual({
			lifecycle: "delayed_start_grace",
			nextStartMs: shiftedStartMs,
		});

		// 3. Armed soccer witness with period=null within 30m grace -> delayed_start_grace.
		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: armedCandidate,
				market: makeMarket({ period: null, ended: false }),
				observedAtMs: startMs + 2 * 60_000,
				previousReadMs: startMs + 90_000,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({ lifecycle: "delayed_start_grace" });

		// 4. Armed soccer witness transitions to live 1H with healthy books -> ready_to_enter.
		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: armedCandidate,
				market: makeMarket({ period: "1H", ended: false }),
				observedAtMs: startMs + 2 * 60_000,
				previousReadMs: startMs + 90_000,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({ lifecycle: "ready_to_enter" });

		// 5. Fatal drops: >30m transient book, >2h schedule drift, book_crossed, >30m period=null.
		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: armedCandidate,
				market: makeMarket({ period: "1H", ended: false }),
				observedAtMs:
					startMs + MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS + 1,
				previousReadMs:
					startMs + MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS - 10_000,
				gameGapLimitMs: 120_000,
				factsFailure: { reason: "book_one_sided" },
			}),
		).toEqual({ lifecycle: "dropped", reason: "book_one_sided" });

		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: armedCandidate,
				market: makeMarket({
					startedAt: new Date(
						startMs + MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS + 60_000,
					).toISOString(),
					period: "NS",
				}),
				observedAtMs: BASE_NOW + 10_000,
				previousReadMs: BASE_NOW,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({
			lifecycle: "dropped",
			reason: "market_identity_or_schedule_changed",
		});

		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: armedCandidate,
				market: makeMarket({ period: "1H", ended: false }),
				observedAtMs: startMs + 10_000,
				previousReadMs: startMs,
				gameGapLimitMs: 120_000,
				factsFailure: { reason: "book_crossed" },
			}),
		).toEqual({ lifecycle: "dropped", reason: "book_crossed" });

		expect(
			evaluateCandidateObservation({
				conditionId: "0xsm",
				candidate: armedCandidate,
				market: makeMarket({ period: null, ended: false }),
				observedAtMs:
					startMs + MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS + 1,
				previousReadMs:
					startMs + MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS - 10_000,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({
			lifecycle: "dropped",
			reason: "live_period_missing_at_start",
		});
	});

	it("keeps initialBatch.allowsDispatch unpoisoned across transient WS book blinks and bounded schedule drift inside firstEntryWindowMs", async () => {
		const startMs = BASE_NOW + 30_000;
		const h = kickoffHarness({
			startMs,
			markets: [
				{
					conditionId: "0xinit-blink",
					eventSlug: "nfl-init-blink-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
				{
					conditionId: "0xinit-fatal",
					eventSlug: "nfl-init-fatal-2026-12-15",
					sportTag: "nfl",
					period: null,
					ended: false,
				},
			],
		});
		await h.lane.setExecution(true);
		await h.settle();
		await h.pollEvery10sTo(startMs - 5_000);

		// Enter live at kickoff: both sessions admitted with initialBatch fence open.
		h.clock.ms = startMs;
		required(h.candidates[0]).state.period = "S1";
		required(h.candidates[1]).state.period = "S1";
		h.callbacks.get("0xinit-blink")?.();
		h.callbacks.get("0xinit-fatal")?.();
		await h.settle();
		expect(h.started).toEqual(["0xinit-blink", "0xinit-fatal"]);
		expect(h.fences.get("0xinit-blink")?.()).toBe(true);
		expect(h.fences.get("0xinit-fatal")?.()).toBe(true);

		// Simulate transient WS book_one_sided blink (firing subscribe listener) + bounded -2m startedAt drift inside firstEntryWindowMs.
		h.clock.ms = startMs + 3_000;
		required(h.candidates[0]).state.startedAt = new Date(
			startMs - 2 * 60_000,
		).toISOString();
		h.qualityByCondition.set("0xinit-blink", { [TOKEN_A]: "one_sided" });
		h.bookCallbacks.get("0xinit-blink")?.();
		expect(h.fences.get("0xinit-blink")?.()).toBe(false);

		// Book recovers 2s later: fence re-opens instead of permanently latching false!
		h.clock.ms = startMs + 5_000;
		h.qualityByCondition.delete("0xinit-blink");
		h.bookCallbacks.get("0xinit-blink")?.();
		expect(h.fences.get("0xinit-blink")?.()).toBe(true);

		// Structural failure (book_crossed via quality) on 0xinit-fatal closes its latch permanently even if two-sided recovers.
		h.qualityByCondition.set("0xinit-fatal", { [TOKEN_A]: "crossed" });
		h.bookCallbacks.get("0xinit-fatal")?.();
		expect(h.fences.get("0xinit-fatal")?.()).toBe(false);
		h.qualityByCondition.delete("0xinit-fatal");
		h.bookCallbacks.get("0xinit-fatal")?.();
		expect(h.fences.get("0xinit-fatal")?.()).toBe(false);

		// Direct unit assertion on pure evaluateInitialBatchDispatch classifier.
		const tokens = [
			{ tokenId: "tok-a", outcome: "Yes" },
			{ tokenId: "tok-b", outcome: "No" },
		] as const;
		const gameObservation = {
			observedAtMs: startMs + 5_000,
			market: {
				conditionId: "0xp",
				question: "P",
				slug: "p",
				eventId: "evt-p",
				eventSlug: "atp-p-2026-12-15",
				sportTag: "atp",
				closed: false,
				acceptingOrders: true,
				tokens: [...tokens],
				state: {
					id: "g-p",
					startedAt: new Date(startMs).toISOString(),
					live: true,
					ended: false,
					period: "S1",
					elapsed: null,
				},
			},
		};
		expect(
			evaluateInitialBatchDispatch({
				structuralValid: true,
				runtimeActive: true,
				windowOpen: true,
				metadataStale: false,
				conditionId: "0xp",
				candidate: {
					eventId: "evt-p",
					eventSlug: "atp-p-2026-12-15",
					requiresLivePeriod: false,
					startMs,
					tokens,
				},
				gameObservation,
				previousReadMs: startMs,
				previousSequence: null,
				gameGapLimitMs: 120_000,
				observedAtMs: startMs + 6_000,
				factsFailure: { reason: "book_one_sided" },
			}),
		).toEqual({
			allowed: false,
			structuralValid: true,
			reason: "book_one_sided",
		});
		expect(
			evaluateInitialBatchDispatch({
				structuralValid: true,
				runtimeActive: true,
				windowOpen: true,
				metadataStale: false,
				conditionId: "0xp",
				candidate: {
					eventId: "evt-p",
					eventSlug: "atp-p-2026-12-15",
					requiresLivePeriod: false,
					startMs,
					tokens,
				},
				gameObservation,
				previousReadMs: startMs,
				previousSequence: null,
				gameGapLimitMs: 120_000,
				observedAtMs: startMs + 6_000,
				factsFailure: { reason: "book_crossed" },
			}),
		).toEqual({
			allowed: false,
			structuralValid: false,
			reason: "book_crossed",
		});
		await h.lane.stop();
	});
});

describe("P000-C delayed NS post-deploy admission, dynamic headroom, and rank risk telemetry", () => {
	it("arms and admits a market reporting period=NS past startedAt (within 2h) across a post-start deploy, while excluding >2h stale NS", async () => {
		const startMs = BASE_NOW - 2 * 60_000;
		const staleStartMs = BASE_NOW - MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS - 60_000;
		const h = allSportsHarness({
			markets: [
				{
					conditionId: "0xnba-delayed-ns",
					eventSlug: "nba-den-por-2026-12-15",
					sportTag: "nba",
					startMs,
					period: "NS",
					ended: null,
				},
				{
					conditionId: "0xnba-stale-ns",
					eventSlug: "nba-old-game-2026-12-15",
					sportTag: "nba",
					startMs: staleStartMs,
					period: "NS",
					ended: false,
				},
			],
		});
		await h.prepare();
		// Even though startedAt is 2m in the past at lane start, explicit NS (ended=null) arms in prepared.
		expect(h.observed()).toEqual(["0xnba-delayed-ns"]);
		expect(h.started).toEqual([]);
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_ready" && l.condition_id === "0xnba-delayed-ns",
			),
		).toHaveLength(1);

		// Tipoff flips NS -> Q1 (ended=false) on next 10s poll: enters cleanly!
		h.clock.ms += 10_000;
		required(h.candidates[0]).state.period = "Q1";
		required(h.candidates[0]).state.ended = false;
		await h.poll("0xnba-delayed-ns");
		expect(h.started).toEqual(["0xnba-delayed-ns"]);
		expect(h.fences.get("0xnba-delayed-ns")?.()).toBe(true);
		await h.lane.stop();
	});

	it("arms delayed NS and late non-soccer null first polls in evaluateCandidateObservation without allowing blind mid-game entry", () => {
		const startMs = BASE_NOW - 2 * 60_000;
		const tokens = [
			{ tokenId: "tok-a", outcome: "Yes" },
			{ tokenId: "tok-b", outcome: "No" },
		] as const;
		const candidate = {
			eventId: "evt-nba",
			eventSlug: "nba-den-por-2026-12-15",
			requiresLivePeriod: false,
			startMs,
			ready: false,
			tokens,
		};
		const mkMarket = (period: string | null, ended: boolean | null) => ({
			conditionId: "0xnba",
			question: "Q",
			slug: "nba",
			eventId: "evt-nba",
			eventSlug: "nba-den-por-2026-12-15",
			sportTag: "nba",
			closed: false,
			acceptingOrders: true,
			tokens: [...tokens],
			state: {
				id: "g-nba",
				startedAt: new Date(startMs).toISOString(),
				live: false,
				ended,
				period,
				elapsed: null,
			},
		});

		// Explicit NS past startMs (with ended=null or false) arms witness instead of dropping not_live_at_start.
		expect(
			evaluateCandidateObservation({
				conditionId: "0xnba",
				candidate,
				market: mkMarket("NS", null),
				observedAtMs: BASE_NOW,
				previousReadMs: null,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({ lifecycle: "pre_start", armWitness: true });

		// Late first non-soccer poll (period=null, ended=false within 30m) arms cleanly.
		expect(
			evaluateCandidateObservation({
				conditionId: "0xnba",
				candidate,
				market: mkMarket(null, false),
				observedAtMs: startMs + 40_000,
				previousReadMs: null,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({ lifecycle: "pre_start", armWitness: true });

		// Active mid-game period (S1/Q1) on unarmed first poll must NOT blindly enter.
		expect(
			evaluateCandidateObservation({
				conditionId: "0xnba",
				candidate,
				market: mkMarket("S1", false),
				observedAtMs: startMs + 40_000,
				previousReadMs: null,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({ lifecycle: "dropped", reason: "not_live_at_start" });
	});

	it("computes effectiveSlotMarketCapUsd headroom, bounds risk polling to 60s, and stamps risk_stopped on rank logs", async () => {
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 50,
				maxOpenCostUsd: 100,
				openCostUsd: 20,
				targetLiveSlots: 4,
			}),
		).toBe(20);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 4,
			}),
		).toBe(10);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 110,
				targetLiveSlots: 4,
			}),
		).toBe(0);
		// Bounds & NaN/Infinity guards: non-finite, non-positive limits/slots, and negative openCostUsd clamp.
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: -50,
				targetLiveSlots: 4,
			}),
		).toBe(10);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 50,
				maxOpenCostUsd: 100,
				openCostUsd: -50,
				targetLiveSlots: 4,
			}),
		).toBe(25);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 0,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 2,
			}),
		).toBe(0);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: -10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 2,
			}),
		).toBe(0);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: -5,
				openCostUsd: -20,
				targetLiveSlots: 2,
			}),
		).toBe(0);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 0,
				openCostUsd: 0,
				targetLiveSlots: 2,
			}),
		).toBe(0);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 0,
			}),
		).toBe(0);
		expect(
			effectiveSlotMarketCapUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: -2,
			}),
		).toBe(0);
		for (const invalid of [
			{
				configuredMarketCapUsd: Number.NaN,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 2,
			},
			{
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: Number.POSITIVE_INFINITY,
				openCostUsd: 0,
				targetLiveSlots: 2,
			},
			{
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: Number.NaN,
				targetLiveSlots: 2,
			},
			{
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: Number.NaN,
			},
			{
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: Number.POSITIVE_INFINITY,
			},
		]) {
			expect(effectiveSlotMarketCapUsd(invalid)).toBe(0);
		}

		const delays: number[] = [];
		const timers: Array<() => void> = [];
		const startedAssignments: Array<{
			conditionId: string;
			marketCapUsd: number;
		}> = [];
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
		const clock = { ms: BASE_NOW };
		const tokens = [
			{ tokenId: "tok-a", outcome: "Yes" },
			{ tokenId: "tok-b", outcome: "No" },
		] as const;
		const futureStart = new Date(BASE_NOW + 60_000).toISOString();
		const m1State = {
			id: "g-1",
			teams: [],
			period: "NS" as string | null,
			live: false,
			ended: false,
			score: null,
			startedAt: futureStart,
			finishedAt: null,
			sport: "nba",
		};
		const m1: MarketMakerGameMarket = {
			conditionId: "0xcap-1",
			eventId: "e-1",
			eventSlug: "nba-1-2026-12-15",
			marketSlug: "nba-1",
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			endDate: new Date(BASE_NOW + 7_200_000).toISOString(),
			volumeUsd: 10_000,
			tickSize: 0.01,
			sportTag: "nba",
			bestBid: 0.48,
			bestAsk: 0.49,
			liquidityUsd: 5_000,
			negRisk: false,
			outcomeCount: 2,
			tokens: [...tokens],
			state: m1State,
		};
		const m2State = { ...m1State, id: "g-2" };
		const m2: MarketMakerGameMarket = {
			...m1,
			conditionId: "0xcap-2",
			eventId: "e-2",
			eventSlug: "nba-2-2026-12-15",
			marketSlug: "nba-2",
			state: m2State,
		};
		let liveMarkets = [m1, m2];
		const listeners = new Map<string, () => void>();
		const factsById = new Map<string, MarketMakerGameMarket>([
			[m1.conditionId, m1],
			[m2.conditionId, m2],
		]);
		let openCostUsd = 20;
		const lane = startMarketMakerLane({
			lane: {
				lane: "prod-test",
				billingAccountId: "acct",
				createdByUserId: "user",
				venue: "live",
				market: { kind: "ranked_universe", liveSlots: 4, paperSlots: 0 },
				config: {
					...DEFAULT_MARKET_MAKER_CONFIG,
					marketCapUsd: 50,
					observationSlots: 4,
				},
				maxMarkets: 4,
				risk: {
					nightLossStopUsd: 30,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 100,
					canaryStartMs: BASE_NOW - 60_000,
				},
			},
			listUniverse: async () => ({
				markets: liveMarkets,
				truncatedByType: {},
				pageCapRows: 2_500,
			}),
			listGameMarkets: async () => liveMarkets,
			readConditionTokens: async () => [...tokens],
			readRisk: async () => ({
				nightStartMs: marketMakerNightStartMs(clock.ms),
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd,
				unmarkedShares: 0,
			}),
			createFeed: (assignment) => ({
				current: () => ({
					conditionId: assignment.conditionId,
					tokens: assignment.tokens.map((t) => ({
						tokenId: t.tokenId,
						outcome: t.outcome,
						book: {
							bestBid: 0.48,
							bestAsk: 0.49,
							bestBidShares: 50,
							bestAskShares: 50,
							observedAtMs: clock.ms,
						},
						metadata: {
							tickSize: 0.01,
							minOrderShares: 5,
							acceptingOrders: true,
							observedAtMs: clock.ms,
						},
					})),
					game: null,
				}),
				gameObservation: () => ({
					market: factsById.get(assignment.conditionId) ?? null,
					observedAtMs: clock.ms,
				}),
				subscribeGame: (fn) => {
					listeners.set(assignment.conditionId, fn);
					return () => listeners.delete(assignment.conditionId);
				},
				subscribe: () => () => {},
				refresh: async () => {},
				stop: () => {},
				gameGapLimitMs: 120_000,
			}),
			captureExecution: () => () => true,
			startJob: (assignment) => {
				startedAssignments.push({
					conditionId: assignment.conditionId,
					marketCapUsd: assignment.config.marketCapUsd,
				});
				return { state: () => "resting", stop: async () => {} };
			},
			logger: capture,
			now: () => clock.ms,
			selectEveryMs: 180_000,
			setTimeout: ((fn: () => void, ms: number) => {
				delays.push(ms);
				timers.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const settle = async () => {
			for (let i = 0; i < 4; i++) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		};
		await lane.setExecution(true);
		await settle();
		// Risk polling cadence clamped to 60s even when selectEveryMs is 180s.
		expect(delays[0]).toBe(60_000);
		const firstRank = lines.find(
			(l) =>
				l.event === "poly.market_maker.rank" &&
				l.ranker_version === "market-ranker/v1",
		);
		expect(firstRank).toMatchObject({
			risk_stopped: false,
			risk_stop_reason: null,
		});
		const firstEntryScan = lines.find(
			(l) => l.event === "poly.market_maker.rank" && l.phase === "entry_scan",
		);
		expect(firstEntryScan).toMatchObject({
			risk_stopped: false,
			risk_stop_reason: null,
		});

		// Both concurrent sessions start at t = +60s and receive effective marketCapUsd = (100 - 20) / 4 = 20.
		clock.ms += 60_000;
		const q1a = {
			...m1,
			state: {
				...m1State,
				period: "Q1",
				live: true,
				ended: false,
			},
		};
		const q1b = {
			...m2,
			state: {
				...m2State,
				period: "Q1",
				live: true,
				ended: false,
			},
		};
		factsById.set(m1.conditionId, q1a);
		factsById.set(m2.conditionId, q1b);
		listeners.get(m1.conditionId)?.();
		listeners.get(m2.conditionId)?.();
		await settle();
		expect(startedAssignments).toEqual([
			{ conditionId: "0xcap-1", marketCapUsd: 20 },
			{ conditionId: "0xcap-2", marketCapUsd: 20 },
		]);

		// Next tick trips open_cost_cap: rank and entry_scan stamp risk_stopped=true and risk_stop_reason="open_cost_cap".
		openCostUsd = 100;
		liveMarkets = [q1a, q1b];
		lines.length = 0;
		timers.shift()?.();
		await settle();
		expect(
			lines.find(
				(l) =>
					l.event === "poly.market_maker.rank" &&
					l.ranker_version === "market-ranker/v1",
			),
		).toMatchObject({
			active_markets: 0,
			risk_stopped: true,
			risk_stop_reason: "open_cost_cap",
		});
		expect(
			lines.find(
				(l) => l.event === "poly.market_maker.rank" && l.phase === "entry_scan",
			),
		).toMatchObject({
			risk_stopped: true,
			risk_stop_reason: "open_cost_cap",
		});
		// Second reading after 60s logs another risk_reading (not gated by 10m).
		expect(lines.filter((l) => l.phase === "risk_reading")).toHaveLength(1);
		await lane.stop();
	});

	it("preserves real-Gamma soccer witnesses (period=null, ended=null) across 8m kickoff delay, discards dead post-start rows, and allows late non-soccer ended=null pre-start arming", async () => {
		const startMs = BASE_NOW + 60_000;
		const lateDecision = evaluateCandidateObservation({
			conditionId: "0xnon-soc-late",
			candidate: {
				eventId: "evt-ns-late",
				eventSlug: "cbb-a-b-2026-12-16",
				requiresLivePeriod: false,
				startMs,
				ready: false,
				tokens: [...TOKENS],
			},
			market: {
				conditionId: "0xnon-soc-late",
				eventId: "evt-ns-late",
				eventSlug: "cbb-a-b-2026-12-16",
				marketSlug: "cbb-a-b-ml",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				tokens: [...TOKENS],
				state: {
					teams: [],
					period: null,
					ended: null,
					score: null,
					startedAt: new Date(startMs).toISOString(),
					finishedAt: null,
					sport: "cbb",
				},
			},
			observedAtMs: startMs + 5 * 60_000,
			previousReadMs: null,
			gameGapLimitMs: 20_000,
			factsFailure: null,
		});
		expect(lateDecision).toEqual({
			lifecycle: "pre_start",
			armWitness: true,
		});

		const soccerStaleOver30m = evaluateCandidateObservation({
			conditionId: "0xsoc-over30-null",
			candidate: {
				eventId: "evt-soc-over30",
				eventSlug: "efl-a-b-2026-12-16",
				requiresLivePeriod: true,
				startMs,
				ready: true,
				tokens: [...TOKENS],
			},
			market: withNormalizedLifecycle({
				conditionId: "0xsoc-over30-null",
				eventId: "evt-soc-over30",
				eventSlug: "efl-a-b-2026-12-16",
				marketSlug: "efl-a-b-ml",
				sportsMarketType: "moneyline",
				requiresLivePeriod: true,
				acceptingOrders: true,
				closed: false,
				tokens: [...TOKENS],
				state: {
					teams: [],
					period: null,
					ended: null,
					score: null,
					startedAt: new Date(startMs).toISOString(),
					finishedAt: null,
					sport: "soccer",
				},
			}),
			observedAtMs: startMs + 30 * 60_000 + 1_000,
			previousReadMs: startMs + 30 * 60_000,
			gameGapLimitMs: 20_000,
			factsFailure: null,
		});
		expect(soccerStaleOver30m).toEqual({
			lifecycle: "dropped",
			reason: "live_period_missing_at_start",
		});

		const clock = { ms: BASE_NOW };
		const timers: Array<() => void> = [];
		const listeners = new Map<string, () => void>();
		const stoppedFeeds = new Set<string>();
		const started: string[] = [];
		const slates: number[] = [];
		const liveState = {
			teams: [],
			period: null as string | null,
			ended: null as boolean | null,
			score: null,
			startedAt: new Date(startMs).toISOString(),
			finishedAt: null,
			sport: "soccer",
		};
		const deadState = {
			teams: [],
			period: null as string | null,
			ended: null as boolean | null,
			score: null,
			startedAt: new Date(startMs).toISOString(),
			finishedAt: null,
			sport: "soccer",
		};
		const markets: MarketMakerGameMarket[] = [
			{
				conditionId: "0xsoc-real-gamma",
				eventId: "evt-real-gamma",
				eventSlug: "efl-cry-sun-2026-12-16",
				marketSlug: "efl-cry-sun-2026-12-16-cry",
				sportTag: "soccer",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				tokens: [...TOKENS],
				tickSize: 0.01,
				outcomeCount: 2,
				liquidityUsd: 150_000,
				bestBid: 0.44,
				bestAsk: 0.45,
				volumeUsd: 25_000,
				endDate: new Date(startMs + 2 * 3_600_000).toISOString(),
				state: liveState,
			},
			{
				conditionId: "0xsoc-dead-zombie",
				eventId: "evt-dead-zombie",
				eventSlug: "cdr-dead-2026-12-16",
				marketSlug: "cdr-dead-2026-12-16-a",
				sportTag: "soccer",
				sportsMarketType: "moneyline",
				acceptingOrders: true,
				closed: false,
				tokens: [...TOKENS],
				tickSize: 0.01,
				outcomeCount: 2,
				liquidityUsd: 50_000,
				bestBid: 0.35,
				bestAsk: 0.36,
				volumeUsd: 15_000,
				endDate: new Date(startMs + 2 * 3_600_000).toISOString(),
				state: deadState,
			},
		];
		const byId = new Map(markets.map((m) => [m.conditionId, m]));
		const capture = {
			debug() {},
			info() {},
			warn() {},
			error() {},
			child() {
				return capture;
			},
		};
		const lane = startMarketMakerLane({
			lane: {
				lane: "prod-gamma-repro",
				billingAccountId: "acct",
				createdByUserId: "user",
				venue: "live",
				market: { kind: "ranked_universe", liveSlots: 2, paperSlots: 0 },
				config: {
					...DEFAULT_MARKET_MAKER_CONFIG,
					observationSlots: 4,
				},
				maxMarkets: 2,
			},
			listUniverse: async () => ({
				markets: markets.map((m) => withNormalizedLifecycle(m, clock.ms)),
				truncatedByType: {},
				pageCapRows: 2_500,
			}),
			listGameMarkets: async () =>
				markets.map((m) => withNormalizedLifecycle(m, clock.ms)),
			readConditionTokens: async () => [...TOKENS],
			createFeed: (assignment) => ({
				current: () => ({
					conditionId: assignment.conditionId,
					tokens: assignment.tokens.map((t) => ({
						tokenId: t.tokenId,
						outcome: t.outcome,
						book: {
							bestBid: 0.44,
							bestAsk: 0.45,
							bestBidShares: 100,
							bestAskShares: 100,
							observedAtMs: clock.ms,
						},
						metadata: {
							tickSize: 0.01,
							minOrderShares: 5,
							acceptingOrders: true,
							observedAtMs: clock.ms,
						},
					})),
					game: null,
				}),
				gameObservation: () => {
					const found = byId.get(assignment.conditionId);
					return {
						market: found ? withNormalizedLifecycle(found, clock.ms) : null,
						observedAtMs: clock.ms,
					};
				},
				subscribeGame: (fn) => {
					listeners.set(assignment.conditionId, fn);
					return () => listeners.delete(assignment.conditionId);
				},
				subscribe: () => () => {},
				refresh: async () => {},
				stop: () => {
					stoppedFeeds.add(assignment.conditionId);
				},
				gameGapLimitMs: 20_000,
			}),
			captureExecution: () => () => true,
			startJob: (assignment) => {
				started.push(assignment.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			onSlate: (snapshot) => {
				slates.push(snapshot.counts.prepared);
			},
			logger: capture,
			now: () => clock.ms,
			selectEveryMs: 60_000,
			setTimeout: ((fn: () => void) => {
				timers.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const settle = async () => {
			for (let i = 0; i < 4; i++) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		};

		await lane.setExecution(true);
		await settle();
		expect(slates.at(-1)).toBe(2);

		// Cross startMs with real Gamma period=null, ended=null and poll every 10s for 8 minutes.
		for (let i = 0; i < 48; i++) {
			clock.ms += 10_000;
			if (clock.ms === startMs + 20_000) {
				// Second match jumps straight to HT at +20s -> drops & discards immediately (no 4h zombie).
				deadState.period = "HT";
				deadState.ended = false;
			}
			listeners.get("0xsoc-real-gamma")?.();
			listeners.get("0xsoc-dead-zombie")?.();
			await settle();
		}
		expect(started).toEqual([]);
		expect(stoppedFeeds.has("0xsoc-dead-zombie")).toBe(true);
		expect(slates.at(-1)).toBe(1);

		// Subsequent 60s prepare() scan must not re-prepare the discarded post-start dead match.
		timers.shift()?.();
		await settle();
		expect(slates.at(-1)).toBe(1);

		// At +8m past scheduled kickoff, Gamma publishes period=1H and ended=false -> enters immediately.
		clock.ms += 10_000;
		liveState.period = "1H";
		liveState.ended = false;
		listeners.get("0xsoc-real-gamma")?.();
		await settle();
		expect(started).toEqual(["0xsoc-real-gamma"]);
		await lane.stop();
	});

	it("arms high-liquidity low-volume pre-start CBB game in prepare() while preserving the hard start-of-game entry gate (bug.5163)", async () => {
		const futureStart = BASE_NOW + 10_000;
		const midGameStart = BASE_NOW - 10 * 60_000;
		const h = allSportsHarness({
			markets: [
				{
					conditionId: "0xcbb-pre-lowvol",
					eventSlug: "cbb-pre-2026-12-16",
					sportTag: "cbb",
					startMs: futureStart,
					period: "NS",
					ended: null,
					volumeUsd: 55,
				},
				{
					conditionId: "0xcbb-already-live",
					eventSlug: "cbb-midgame-2026-12-16",
					sportTag: "cbb",
					startMs: midGameStart,
					period: "1H",
					ended: false,
					volumeUsd: 80_000,
				},
			],
		});
		await h.prepare();
		// High-liquidity ($15k), $55 pre-tip volume arms; already-live midgame market never arms or enters.
		expect(h.observed()).toEqual(["0xcbb-pre-lowvol"]);
		expect(h.started).toEqual([]);

		// Tip-off flips NS -> 1H (ended=false): enters cleanly!
		h.advanceTo(futureStart);
		required(h.candidates[0]).state.period = "1H";
		required(h.candidates[0]).state.ended = false;
		await h.poll("0xcbb-pre-lowvol");
		expect(h.started).toEqual(["0xcbb-pre-lowvol"]);
		await h.lane.stop();
	});

	it("never lets a tagless market read downgrade requiresLivePeriod or smuggle lifecyclePhase/openingLive past fail-closed gating (bug.5163)", async () => {
		const startMs = NOW;
		const tokens = [
			{ tokenId: TOKEN_A, outcome: "Home" },
			{ tokenId: TOKEN_B, outcome: "Away" },
		] as const;
		const downgradedMarket: MarketMakerGameMarket = {
			conditionId: CONDITION,
			eventId: "evt-downgrade",
			eventSlug: "friendly-a-b-2026-12-16",
			sportsMarketType: "moneyline",
			sportTag: null,
			requiresLivePeriod: false,
			lifecyclePhase: "live",
			openingLive: true,
			closed: false,
			acceptingOrders: true,
			tokens: [...tokens],
			state: {
				teams: [],
				period: null,
				ended: false,
				score: null,
				startedAt: new Date(startMs).toISOString(),
				finishedAt: null,
				sport: null,
			},
		};

		// 1. Facts feed refuses to downgrade assignment.requiresLivePeriod or forward untrusted live/openingLive flags.
		const feed = createMarketMakerFactsFeed({
			assignment: { ...ASSIGNMENT, requiresLivePeriod: true },
			books: bookSource(),
			readMetadata: async () => RULES,
			readGame: async () => downgradedMarket,
			wallNow: () => startMs + 60_000,
			logger: silent,
			...noTimers,
		});
		expect(feed.current()?.game).toBeNull();
		await feed.refresh();
		const afterGame = feed.current()?.game;
		expect(afterGame).toMatchObject({
			requiresLivePeriod: true,
			period: null,
			ended: false,
			endedConfirmed: true,
		});
		expect(afterGame?.lifecyclePhase).toBeUndefined();
		expect(afterGame?.openingLive).toBeUndefined();
		feed.stop();

		// 2. Lane observation holds delayed-start grace inside 30m and drops at >30m instead of entering.
		expect(
			evaluateCandidateObservation({
				conditionId: CONDITION,
				candidate: {
					eventId: "evt-downgrade",
					eventSlug: "friendly-a-b-2026-12-16",
					requiresLivePeriod: true,
					startMs,
					ready: true,
					tokens: [...tokens],
				},
				market: downgradedMarket,
				observedAtMs: startMs + 60_000,
				previousReadMs: startMs - 1_000,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toMatchObject({ lifecycle: "delayed_start_grace" });

		expect(
			evaluateCandidateObservation({
				conditionId: CONDITION,
				candidate: {
					eventId: "evt-downgrade",
					eventSlug: "friendly-a-b-2026-12-16",
					requiresLivePeriod: true,
					startMs,
					ready: true,
					tokens: [...tokens],
				},
				market: downgradedMarket,
				observedAtMs: startMs + 31 * 60_000,
				previousReadMs: startMs + 30 * 60_000,
				gameGapLimitMs: 120_000,
				factsFailure: null,
			}),
		).toEqual({
			lifecycle: "dropped",
			reason: "live_period_missing_at_start",
		});

		// 3. Initial batch dispatch gate refuses to enter when downgraded market claims live without a live period.
		expect(
			evaluateInitialBatchDispatch({
				structuralValid: true,
				runtimeActive: true,
				windowOpen: true,
				metadataStale: false,
				conditionId: CONDITION,
				candidate: {
					eventId: "evt-downgrade",
					eventSlug: "friendly-a-b-2026-12-16",
					requiresLivePeriod: true,
					startMs,
					tokens,
				},
				gameObservation: {
					observedAtMs: startMs + 5_000,
					market: downgradedMarket,
				},
				previousReadMs: startMs,
				previousSequence: null,
				gameGapLimitMs: 120_000,
				observedAtMs: startMs + 6_000,
				factsFailure: null,
			}),
		).toEqual({
			allowed: false,
			structuralValid: false,
			reason: "not_live",
		});
	});
});

describe("market maker warm deploy handover & durable state (bug.5165)", () => {
	it("persists armed/active/fill/halt state, survives stop('handover') + kickoff race, rejects cold mid-game, and cleans failed warm orphans", async () => {
		const runtimeRows = new Map<string, Record<string, unknown>>();
		let haltRow: {
			reason: string | null;
			nightStartMs: number | null;
			revision: number | null;
			riskStartMs: number | null;
			lossBudgetUsd: number | null;
		} | null = null;

		const stateStore: import("@/features/algorithms/market-maker/runtime").MakerRuntimeStateStore =
			{
				loadState: async (key) =>
					[...runtimeRows.values()].filter(
						(r) =>
							r.billingAccountId === key.billingAccountId &&
							r.environment === key.environment &&
							r.algorithmId === key.algorithmId &&
							r.controlRevision === key.controlRevision &&
							r.configHash === key.configHash &&
							r.plannerDigest === key.plannerDigest,
					) as never,
				listActiveForRecovery: async (key) =>
					[...runtimeRows.values()]
						.filter(
							(r) =>
								r.billingAccountId === key.billingAccountId &&
								r.controlRevision === key.controlRevision &&
								r.configHash === key.configHash &&
								r.plannerDigest === key.plannerDigest &&
								r.phase === "active" &&
								r.armedAtMs !== null &&
								r.enteredAtMs !== null,
						)
						.map((r) => String(r.conditionId)),
				upsertCondition: async (row) => {
					runtimeRows.set(row.conditionId, {
						...row,
						updatedAt: new Date(),
					});
				},
				clearActiveForAccount: async () => {
					for (const [k, v] of runtimeRows) {
						if (v.phase === "active") {
							runtimeRows.set(k, { ...v, phase: "spent", enteredAtMs: null });
						}
					}
				},
				pruneExpired: async () => 0,
			};

		const controlStore = {
			getObservation: async () =>
				haltRow
					? {
							observedRevision: haltRow.revision ?? 1,
							leaderEpoch: 1,
							buildSha: "sha",
							stopStatus: "ENABLED" as const,
							observedAt: new Date(),
							haltReason: haltRow.reason,
							haltNightStartMs: haltRow.nightStartMs,
							haltRevision: haltRow.revision,
							haltRiskStartMs: haltRow.riskStartMs,
							haltLossBudgetUsd: haltRow.lossBudgetUsd,
						}
					: null,
			setHaltState: async (
				_key: unknown,
				h: {
					reason: string | null;
					nightStartMs: number | null;
					revision: number;
					riskStartMs: number | null;
					lossBudgetUsd: number | null;
				},
			) => {
				haltRow = h;
			},
		};

		const COND_WARM_ACTIVE = CONDITION;
		const COND_WARM_PREPARED =
			"0xaaaa2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186718";
		const COND_COLD =
			"0xbbbb2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186718";
		const COND_ENDED =
			"0xcccc2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186718";
		const TOKENS = [
			{ tokenId: TOKEN_A, outcome: "Cavaliers" },
			{ tokenId: TOKEN_B, outcome: "Heat" },
		];
		const baseNow = Date.parse("2026-12-17T01:00:00Z");
		let nowMs = baseNow;

		// Seed durable rows mimicking Lane 1 prior to pod handover:
		// 1. COND_WARM_ACTIVE entered live before deploy, with recorded fill timestamp
		// 2. COND_WARM_PREPARED armed pregame before deploy, hits kickoff right during boot recovery!
		// 3. COND_ENDED ended on Gamma during deploy downtime
		// Plus COND_COLD exists only on live Gamma (never in runtimeRows) -> must remain strictly refused!
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_WARM_ACTIVE,
			controlRevision: 10,
			configHash: "cfg-1",
			plannerDigest: "dig-1",
			phase: "active",
			eventId: "evt-warm",
			eventSlug: "nba-warm-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow - 1_200_000,
			endMs: baseNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 1_300_000,
			enteredAtMs: baseNow - 1_100_000,
			spentUntilMs: baseNow + 10_000_000,
			rankStrikes: 1,
			overChecks: 0,
			lastFillAtByToken: { [TOKEN_A]: baseNow - 60_000 },
			expiresAt: new Date(baseNow + 10_000_000),
		});
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_WARM_PREPARED,
			controlRevision: 10,
			configHash: "cfg-1",
			plannerDigest: "dig-1",
			phase: "prepared",
			eventId: "evt-prep",
			eventSlug: "nba-prep-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow - 5_000,
			endMs: baseNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 300_000,
			enteredAtMs: null,
			spentUntilMs: null,
			expiresAt: new Date(baseNow + 10_000_000),
		});
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_ENDED,
			controlRevision: 10,
			configHash: "cfg-1",
			plannerDigest: "dig-1",
			phase: "active",
			eventId: "evt-ended",
			eventSlug: "nba-ended-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow - 7_200_000,
			endMs: baseNow + 600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 7_500_000,
			enteredAtMs: baseNow - 7_000_000,
			spentUntilMs: baseNow + 10_000_000,
			expiresAt: new Date(baseNow + 10_000_000),
		});

		const canceledOrphans: string[] = [];
		const startedJobs: Array<{
			conditionId: string;
			hasInitialBatch: boolean;
			adoptRestingOrders: boolean;
			initialLastFillAtByToken?: Readonly<Record<string, number>>;
			stoppedMode?: string;
		}> = [];
		const gameSubscribers = new Map<string, (at: number) => void>();

		const lane = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:r10",
				maxMarkets: 4,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 6 },
			},
			now: () => nowMs,
			stateStore,
			controlStore,
			controlRevision: 10,
			configHash: "cfg-1",
			plannerDigest: "dig-1",
			initialDesiredEnabled: true,
			cancelMarketOrders: async (cid) => {
				canceledOrphans.push(cid);
			},
			captureExecution: () => () => true,
			listUniverse: async () => ({
				markets: [
					{
						conditionId: COND_WARM_PREPARED,
						eventId: "evt-prep",
						eventSlug: "nba-prep-2026-12-16",
						sportTag: "nba",
						sportsMarketType: "moneyline",
						outcomeCount: 2,
						liquidityUsd: 100_000,
						volumeUsd: 50_000,
						bestBid: 0.48,
						bestAsk: 0.5,
						endDate: new Date(baseNow + 3_600_000).toISOString(),
						tickSize: 0.01,
						acceptingOrders: true,
						closed: false,
						requiresLivePeriod: false,
						lifecyclePhase: "live",
						state: {
							startedAt: new Date(baseNow - 5_000).toISOString(),
							ended: false,
							period: "LIVE",
						},
					} as MarketMakerGameMarket,
					{
						conditionId: COND_COLD,
						eventId: "evt-cold",
						eventSlug: "nba-cold-2026-12-16",
						sportTag: "nba",
						sportsMarketType: "moneyline",
						outcomeCount: 2,
						liquidityUsd: 100_000,
						volumeUsd: 50_000,
						bestBid: 0.48,
						bestAsk: 0.5,
						endDate: new Date(baseNow + 3_600_000).toISOString(),
						tickSize: 0.01,
						acceptingOrders: true,
						closed: false,
						requiresLivePeriod: false,
						lifecyclePhase: "live",
						state: {
							startedAt: new Date(baseNow - 1_200_000).toISOString(),
							ended: false,
							period: "LIVE",
						},
					} as MarketMakerGameMarket,
				],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (assignment) => {
				const ended = assignment.conditionId === COND_ENDED;
				return {
					current: () => ({
						conditionId: assignment.conditionId,
						tokens: assignment.tokens.map((t) => ({
							tokenId: t.tokenId,
							outcome: t.outcome,
							book: {
								bestBid: 0.48,
								bestAsk: 0.5,
								bestBidShares: 100,
								bestAskShares: 100,
								observedAtMs: nowMs,
							},
							metadata: {
								tickSize: 0.01,
								minOrderShares: 5,
								acceptingOrders: !ended,
								observedAtMs: nowMs,
							},
						})),
						game: {
							ended,
							live: !ended,
							period: ended ? "FINAL" : "LIVE",
						} as never,
					}),
					gameObservation: () => ({
						observedAtMs:
							assignment.conditionId === COND_WARM_PREPARED ? nowMs + 1 : nowMs,
						market: {
							conditionId: assignment.conditionId,
							eventId:
								assignment.conditionId === COND_WARM_PREPARED
									? "evt-prep"
									: "evt-warm",
							eventSlug:
								assignment.conditionId === COND_WARM_PREPARED
									? "nba-prep-2026-12-16"
									: "nba-warm-2026-12-16",
							sportTag: "nba",
							endDate: new Date(baseNow + 3_600_000).toISOString(),
							acceptingOrders: !ended,
							closed: false,
							requiresLivePeriod: false,
							lifecyclePhase: ended ? "terminal" : "live",
							tokens: TOKENS,
							state: {
								startedAt: new Date(baseNow - 5_000).toISOString(),
								ended,
								period: ended ? "FINAL" : "LIVE",
							},
						} as unknown as MarketMakerGameMarket,
					}),
					subscribeGame: (fn) => {
						gameSubscribers.set(assignment.conditionId, fn);
						return () => gameSubscribers.delete(assignment.conditionId);
					},
					subscribe: () => () => {},
					refresh: async () => {},
					stop: () => {},
					gameGapLimitMs: 20_000,
				};
			},
			startJob: (assignment, _facts, initialBatch, options) => {
				const rec: (typeof startedJobs)[number] = {
					conditionId: assignment.conditionId,
					hasInitialBatch: initialBatch !== undefined,
					adoptRestingOrders: options?.adoptRestingOrders === true,
					...(options?.initialLastFillAtByToken
						? { initialLastFillAtByToken: options.initialLastFillAtByToken }
						: {}),
				};
				startedJobs.push(rec);
				return {
					state: () => "resting",
					stop: async (mode?: string) => {
						rec.stoppedMode = mode ?? "cancel_orders";
					},
				};
			},
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			} as never,
			selectEveryMs: 60_000,
			setTimeout: ((_fn: () => void) =>
				0 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});

		// Flush hydration before setExecution(true); fire game change on COND_WARM_PREPARED DURING recovery!
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
		nowMs += 1_000;
		gameSubscribers.get(COND_WARM_PREPARED)?.(nowMs);
		expect(startedJobs).toHaveLength(0);

		// Now recovery completes -> setExecution(true) promotes warm active + staged prepared!
		await lane.setExecution(true);
		expect(canceledOrphans).toEqual([COND_ENDED]);
		expect(runtimeRows.get(COND_ENDED)?.phase).toBe("finished");
		expect(startedJobs).toEqual([
			expect.objectContaining({
				conditionId: COND_WARM_ACTIVE,
				hasInitialBatch: false,
				adoptRestingOrders: true,
				initialLastFillAtByToken: { [TOKEN_A]: baseNow - 60_000 },
			}),
			expect.objectContaining({
				conditionId: COND_WARM_PREPARED,
				hasInitialBatch: true,
				adoptRestingOrders: false,
			}),
		]);
		// Cold mid-game match without prior armed row was strictly refused.
		expect(startedJobs.some((j) => j.conditionId === COND_COLD)).toBe(false);

		// Handover stop keeps active DB rows intact and passes "handover" to sessions!
		await lane.stop("handover");
		expect(startedJobs[0]?.stoppedMode).toBe("handover");
		expect(startedJobs[1]?.stoppedMode).toBe("handover");
		expect(runtimeRows.get(COND_WARM_ACTIVE)?.phase).toBe("active");

		// Sticky halt survival across restart + revision toggle (bound to riskStart + lossBudgetUsd),
		// AND fail-closed warm active orphan retention if cancelMarketOrders throws!
		haltRow = {
			reason: "loss_budget_spent",
			nightStartMs: marketMakerNightStartMs(baseNow),
			revision: 10,
			riskStartMs: baseNow - 86_400_000,
			lossBudgetUsd: 100,
		};
		let failCancelOnce = true;
		const canceledAfterRetry: string[] = [];
		const startedHalted: string[] = [];
		const haltedLane = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:r11",
				maxMarkets: 4,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 6 },
				risk: {
					canaryStartMs: baseNow - 86_400_000,
					nightLossStopUsd: 30,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 200,
				},
			},
			now: () => nowMs,
			stateStore,
			controlStore,
			controlRevision: 10,
			configHash: "cfg-1",
			plannerDigest: "dig-1",
			initialDesiredEnabled: true,
			readRisk: async () => ({
				nightStartMs: marketMakerNightStartMs(nowMs),
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd: 0,
				unmarkedShares: 0,
			}),
			cancelMarketOrders: async (cid) => {
				if (failCancelOnce) {
					failCancelOnce = false;
					throw new Error("clob_timeout");
				}
				canceledAfterRetry.push(cid);
			},
			listUniverse: async () => ({
				markets: [],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (a) => ({
				current: () => ({
					conditionId: a.conditionId,
					tokens: [],
					game: null,
				}),
				subscribe: () => () => {},
				refresh: async () => {},
				stop: () => {},
			}),
			startJob: (a) => {
				startedHalted.push(a.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			} as never,
			selectEveryMs: 60_000,
			setTimeout: ((_fn: () => void) =>
				0 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		// First setExecution(true) refuses admission under sticky loss_budget_spent and tries orphan cancel -> throws once -> fails closed (keeps active!)
		await haltedLane.setExecution(true);
		expect(startedHalted).toHaveLength(0);
		expect(runtimeRows.get(COND_WARM_ACTIVE)?.phase).toBe("active");
		// Second attempt retries orphan cancel -> succeeds and transitions DB row out of active!
		await haltedLane.setExecution(true);
		expect(canceledAfterRetry).toEqual([COND_WARM_PREPARED, COND_WARM_ACTIVE]);
		expect(runtimeRows.get(COND_WARM_PREPARED)?.phase).toBe("spent");
		expect(runtimeRows.get(COND_WARM_ACTIVE)?.phase).toBe("spent");
		await haltedLane.stop("cancel_orders");

		// Prepared witness that loses readiness / is discarded before kickoff must disarm in Postgres
		// so a subsequent mid-game restart never resurrects it with ready=true.
		const COND_DISARMED =
			"0xdddd2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186718";
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_DISARMED,
			controlRevision: 10,
			configHash: "cfg-1",
			plannerDigest: "dig-1",
			phase: "prepared",
			eventId: "evt-disarm",
			eventSlug: "nba-disarm-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow - 60_000,
			endMs: baseNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 300_000,
			enteredAtMs: null,
			spentUntilMs: null,
			expiresAt: new Date(baseNow + 10_000_000),
		});
		const disarmedLane = startMarketMakerLane({
			lane: { ...LANE, lane: "candidate-a:r10", maxMarkets: 4 },
			now: () => nowMs,
			stateStore,
			controlStore: { getObservation: async () => null },
			controlRevision: 10,
			configHash: "cfg-1",
			plannerDigest: "dig-1",
			listUniverse: async () => ({
				markets: [],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (a) => ({
				current: () => ({
					conditionId: a.conditionId,
					tokens: [],
					game: null,
				}),
				gameObservation: () => ({
					observedAtMs: nowMs + 1,
					market: null,
				}),
				subscribe: () => () => {},
				refresh: async () => {},
				stop: () => {},
			}),
			startJob: () => {
				throw new Error("should not start disarmed market");
			},
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			} as never,
			selectEveryMs: 60_000,
			setTimeout: ((_fn: () => void) =>
				0 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await disarmedLane.setExecution(true);
		await disarmedLane.stop("handover");
		expect(runtimeRows.get(COND_DISARMED)?.phase).toBe("disarmed");

		// Warm-active promotion reservation vs prepared kickoff race (maxMarkets = 1):
		// a restored prepared market going live during promotePendingWarm awaits must not steal the slot
		// or cause the warm-active live market to be orphan-cancelled.
		const COND_RACE_WARM =
			"0xeeee2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186719";
		const COND_RACE_PREP =
			"0xffff2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186720";
		const raceNow = 1_700_200_000_000;
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_RACE_WARM,
			controlRevision: 11,
			configHash: "cfg-race",
			plannerDigest: "dig-race",
			phase: "active",
			eventId: "evt-race-warm",
			eventSlug: "nba-race-warm-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: raceNow - 120_000,
			endMs: raceNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: raceNow - 600_000,
			enteredAtMs: raceNow - 120_000,
			spentUntilMs: raceNow + 10_000_000,
			expiresAt: new Date(raceNow + 10_000_000),
		});
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_RACE_PREP,
			controlRevision: 11,
			configHash: "cfg-race",
			plannerDigest: "dig-race",
			phase: "prepared",
			eventId: "evt-race-prep",
			eventSlug: "nba-race-prep-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: raceNow + 60_000,
			endMs: raceNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: raceNow - 300_000,
			enteredAtMs: null,
			spentUntilMs: null,
			expiresAt: new Date(raceNow + 10_000_000),
		});
		let releaseWarmRefresh!: () => void;
		const warmRefreshGate = new Promise<void>((resolve) => {
			releaseWarmRefresh = resolve;
		});
		let prepPeriod: string | null = null;
		let prepGameCb: (() => void) | undefined;
		const raceStarted: Array<{ conditionId: string; adopt?: boolean }> = [];
		const raceOrphans: string[] = [];
		let warmStopSelf = false;
		let raceTickClock = raceNow;
		let scheduledTick: (() => void) | undefined;
		const makeRaceMarket = (
			conditionId: string,
			eventId: string,
			eventSlug: string,
			startMs: number,
			endMs: number,
			period: string | null,
		): MarketMakerGameMarket => ({
			conditionId,
			eventId,
			eventSlug,
			marketSlug: `${eventSlug}-ml`,
			sportTag: "nba",
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			tokens: TOKENS,
			tickSize: 0.01,
			outcomeCount: 2,
			liquidityUsd: 15_000,
			bestBid: 0.48,
			bestAsk: 0.5,
			volumeUsd: 10_000,
			endDate: new Date(endMs).toISOString(),
			state: {
				teams: [],
				period,
				ended: false,
				score: null,
				startedAt: new Date(startMs).toISOString(),
				finishedAt: null,
				sport: "nba",
			},
		});
		const raceLane = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:r11",
				maxMarkets: 1,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 2 },
			},
			now: () => raceTickClock,
			stateStore,
			controlStore: { getObservation: async () => null },
			controlRevision: 11,
			configHash: "cfg-race",
			plannerDigest: "dig-race",
			listUniverse: async () => ({
				markets: [],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (a) => {
				if (a.conditionId === COND_RACE_WARM) {
					const warmMarket = () =>
						withNormalizedLifecycle(
							makeRaceMarket(
								COND_RACE_WARM,
								"evt-race-warm",
								"nba-race-warm-2026-12-16",
								raceNow - 120_000,
								raceNow + 3_600_000,
								"1Q",
							),
							raceTickClock,
						);
					return {
						current: () => ({
							conditionId: COND_RACE_WARM,
							tokens: TOKENS.map((token) => ({
								...token,
								book: {
									...required(top(token.tokenId, 0.45, 0.5).book),
									observedAtMs: raceTickClock,
								},
								metadata: { ...RULES, observedAtMs: raceTickClock },
							})),
							game: warmMarket().state,
						}),
						gameObservation: () => ({
							observedAtMs: raceTickClock,
							market: warmMarket(),
						}),
						subscribe: () => () => {},
						refresh: () => warmRefreshGate,
						stop: () => {},
					};
				}
				const prepMarket = () =>
					withNormalizedLifecycle(
						makeRaceMarket(
							COND_RACE_PREP,
							"evt-race-prep",
							"nba-race-prep-2026-12-16",
							raceNow + 60_000,
							raceNow + 3_600_000,
							prepPeriod,
						),
						raceTickClock,
					);
				return {
					current: () => ({
						conditionId: COND_RACE_PREP,
						tokens: TOKENS.map((token) => ({
							...token,
							book: {
								...required(top(token.tokenId, 0.45, 0.5).book),
								observedAtMs: raceTickClock,
							},
							metadata: { ...RULES, observedAtMs: raceTickClock },
						})),
						game: prepMarket().state,
					}),
					gameObservation: () => ({
						observedAtMs: raceTickClock,
						market: prepMarket(),
					}),
					subscribe: () => () => {},
					subscribeGame: (cb) => {
						prepGameCb = cb;
						return () => {
							prepGameCb = undefined;
						};
					},
					refresh: async () => {},
					stop: () => {},
				};
			},
			startJob: (a, _f, _b, hooks) => {
				raceStarted.push({
					conditionId: a.conditionId,
					adopt: hooks?.adoptRestingOrders,
				});
				return {
					state: () => (warmStopSelf ? "stopped" : "resting"),
					stop: async () => {},
				};
			},
			cancelMarketOrders: async (cid) => {
				raceOrphans.push(cid);
			},
			captureExecution: () => () => true,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			} as never,
			selectEveryMs: 60_000,
			setTimeout: ((fn: () => void) => {
				scheduledTick = fn;
				return 1 as unknown as ReturnType<typeof setTimeout>;
			}) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		const execPromise = raceLane.setExecution(true);
		await drainLaneMicrotasks();
		// While promotePendingWarm awaits warmRefreshGate, prepared candidate transitions live.
		raceTickClock = raceNow + 65_000;
		prepPeriod = "1Q";
		prepGameCb?.();
		releaseWarmRefresh();
		await execPromise;
		await drainLaneMicrotasks();
		expect(raceStarted).toEqual([{ conditionId: COND_RACE_WARM, adopt: true }]);
		expect(raceOrphans).toEqual([]);
		expect(runtimeRows.get(COND_RACE_PREP)?.phase).toBe("disarmed");

		// Self-stopped session cleanup in tick() must transition poly_maker_runtime_state from active -> spent
		// so a subsequent restart does not re-adopt it.
		warmStopSelf = true;
		expect(scheduledTick).toBeTypeOf("function");
		scheduledTick?.();
		await drainLaneMicrotasks();
		await raceLane.stop("handover");
		expect(runtimeRows.get(COND_RACE_WARM)?.phase).toBe("spent");

		const postSelfStopStarted: string[] = [];
		const postSelfStopLane = startMarketMakerLane({
			lane: { ...LANE, lane: "candidate-a:r11", maxMarkets: 1 },
			now: () => raceTickClock,
			stateStore,
			controlStore: { getObservation: async () => null },
			controlRevision: 11,
			configHash: "cfg-race",
			plannerDigest: "dig-race",
			listUniverse: async () => ({
				markets: [],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: () => {
				throw new Error("should not create feed for spent market");
			},
			startJob: (a) => {
				postSelfStopStarted.push(a.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			} as never,
			selectEveryMs: 60_000,
			setTimeout: ((_fn: () => void) =>
				0 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await postSelfStopLane.setExecution(true);
		expect(postSelfStopStarted).toEqual([]);
		await postSelfStopLane.stop("handover");

		// 1. Live controlRevision update on setExecution(true, mode, 2):
		// booting disabled at r1, arming a prepared candidate, enabling at r2 must re-stamp prepared -> r2,
		// persist active -> r2, and persist sticky halt -> r2.
		const revNow = 1_700_300_000_000;
		let revPeriod: string | null = null;
		let revGameCb: (() => void) | undefined;
		const revHalts: Array<{ reason: string | null; revision: number }> = [];
		const COND_REV_UPGRADE =
			"0x77772abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186721";
		const revMarket = (period: string | null): MarketMakerGameMarket => ({
			conditionId: COND_REV_UPGRADE,
			eventId: "evt-rev",
			eventSlug: "nba-rev-2026-12-16",
			marketSlug: "nba-rev-ml",
			sportTag: "nba",
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			tokens: TOKENS,
			tickSize: 0.01,
			outcomeCount: 2,
			liquidityUsd: 50_000,
			bestBid: 0.48,
			bestAsk: 0.5,
			volumeUsd: 20_000,
			endDate: new Date(revNow + 3_600_000).toISOString(),
			state: {
				teams: [],
				period,
				ended: false,
				score: null,
				startedAt: new Date(revNow + 10_000).toISOString(),
				finishedAt: null,
				sport: "nba",
			},
		});
		let triggerBudgetHalt = false;
		let revClock = revNow;
		let revTick: (() => void) | undefined;
		const revLane = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:rev",
				maxMarkets: 1,
				risk: {
					canaryStartMs: revNow - 86_400_000,
					nightLossStopUsd: 30,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 200,
				},
			},
			now: () => revClock,
			stateStore,
			controlStore: {
				getObservation: async () => null,
				setHaltState: async (_k, h) => {
					revHalts.push({ reason: h.reason, revision: h.revision });
				},
			},
			controlRevision: 1,
			configHash: "cfg-rev",
			plannerDigest: "dig-rev",
			initialDesiredEnabled: false,
			readRisk: async () => ({
				nightStartMs: marketMakerNightStartMs(revClock),
				nightLossUsd: 0,
				totalLossUsd: triggerBudgetHalt ? 150 : 0,
				openCostUsd: 0,
				openMarkets: 0,
				unsettledFills: 0,
			}),
			listUniverse: async () => ({
				markets: [withNormalizedLifecycle(revMarket(revPeriod), revClock)],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: () => ({
				current: () => ({
					conditionId: COND_REV_UPGRADE,
					tokens: TOKENS.map((token) => ({
						...token,
						book: {
							...required(top(token.tokenId, 0.48, 0.5).book),
							observedAtMs: revClock,
						},
						metadata: { ...RULES, observedAtMs: revClock },
					})),
					game: withNormalizedLifecycle(revMarket(revPeriod), revClock).state,
				}),
				gameObservation: () => ({
					observedAtMs: revClock,
					market: withNormalizedLifecycle(revMarket(revPeriod), revClock),
				}),
				subscribe: () => () => {},
				subscribeGame: (cb) => {
					revGameCb = cb;
					return () => {
						revGameCb = undefined;
					};
				},
				refresh: async () => {},
				stop: () => {},
			}),
			startJob: () => ({ state: () => "resting", stop: async () => {} }),
			captureExecution: () => () => true,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			} as never,
			selectEveryMs: 60_000,
			setTimeout: ((fn: () => void) => {
				revTick = fn;
				return 1 as unknown as ReturnType<typeof setTimeout>;
			}) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await drainLaneMicrotasks();
		expect(runtimeRows.get(COND_REV_UPGRADE)?.phase).toBe("prepared");
		expect(runtimeRows.get(COND_REV_UPGRADE)?.controlRevision).toBe(1);

		await revLane.setExecution(true, "cancel_orders", 2);
		await drainLaneMicrotasks();
		expect(runtimeRows.get(COND_REV_UPGRADE)?.phase).toBe("prepared");
		expect(runtimeRows.get(COND_REV_UPGRADE)?.controlRevision).toBe(2);

		revClock = revNow + 15_000;
		revPeriod = "1Q";
		revGameCb?.();
		await drainLaneMicrotasks();
		expect(runtimeRows.get(COND_REV_UPGRADE)?.phase).toBe("active");
		expect(runtimeRows.get(COND_REV_UPGRADE)?.controlRevision).toBe(2);

		triggerBudgetHalt = true;
		revTick?.();
		await drainLaneMicrotasks();
		expect(revHalts).toEqual([{ reason: "loss_budget_spent", revision: 2 }]);
		expect(runtimeRows.get(COND_REV_UPGRADE)?.phase).toBe("spent");
		expect(runtimeRows.get(COND_REV_UPGRADE)?.controlRevision).toBe(2);
		await revLane.stop("handover");

		// 2. promotePendingWarm() must reject warm-active row when fresh Gamma market reports
		// closed=true or acceptingOrders=false even if CLOB metadata is null, AND
		// 3. setExecution(false, "handover") must preserve pendingReadyEntries in Postgres (not disarm),
		// AND 4. transient loadState failure retries ensureHydrated instead of locking hydratedOnce=true.
		const COND_GAMMA_CLOSED =
			"0x88882abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186722";
		const COND_GAMMA_NO_ACCEPT =
			"0x99992abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186723";
		const COND_HANDOVER_STAGE =
			"0x66662abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186724";
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_GAMMA_CLOSED,
			controlRevision: 12,
			configHash: "cfg-gamma",
			plannerDigest: "dig-gamma",
			phase: "active",
			eventId: "evt-gc",
			eventSlug: "nba-gc-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: revNow - 120_000,
			endMs: revNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: revNow - 300_000,
			enteredAtMs: revNow - 120_000,
			spentUntilMs: revNow + 10_000_000,
			expiresAt: new Date(revNow + 10_000_000),
		});
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_GAMMA_NO_ACCEPT,
			controlRevision: 12,
			configHash: "cfg-gamma",
			plannerDigest: "dig-gamma",
			phase: "active",
			eventId: "evt-gna",
			eventSlug: "nba-gna-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: revNow - 120_000,
			endMs: revNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: revNow - 300_000,
			enteredAtMs: revNow - 120_000,
			spentUntilMs: revNow + 10_000_000,
			expiresAt: new Date(revNow + 10_000_000),
		});
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_HANDOVER_STAGE,
			controlRevision: 12,
			configHash: "cfg-gamma",
			plannerDigest: "dig-gamma",
			phase: "prepared",
			eventId: "evt-ho",
			eventSlug: "nba-ho-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: revNow + 10_000,
			endMs: revNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: revNow - 300_000,
			enteredAtMs: null,
			spentUntilMs: null,
			expiresAt: new Date(revNow + 10_000_000),
		});
		let loadFailOnce = true;
		const gammaOrphans: string[] = [];
		const gammaStarted: string[] = [];
		const hoPeriod: string | null = null;
		const gammaClock = revNow;
		const gammaLane = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:r12",
				maxMarkets: 3,
				config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 4 },
			},
			now: () => gammaClock,
			stateStore: {
				...stateStore,
				loadState: async (k) => {
					if (loadFailOnce) {
						loadFailOnce = false;
						throw new Error("transient_read_timeout");
					}
					return stateStore.loadState(k);
				},
			},
			controlStore: { getObservation: async () => null },
			controlRevision: 12,
			configHash: "cfg-gamma",
			plannerDigest: "dig-gamma",
			initialDesiredEnabled: true,
			listUniverse: async () => ({
				markets: [],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (a) => {
				if (a.conditionId === COND_HANDOVER_STAGE) {
					const m: MarketMakerGameMarket = {
						...revMarket(hoPeriod),
						conditionId: COND_HANDOVER_STAGE,
						eventId: "evt-ho",
						eventSlug: "nba-ho-2026-12-16",
					};
					return {
						current: () => ({
							conditionId: COND_HANDOVER_STAGE,
							tokens: TOKENS.map((t) => ({
								...t,
								book: {
									...required(top(t.tokenId, 0.48, 0.5).book),
									observedAtMs: gammaClock,
								},
								metadata: { ...RULES, observedAtMs: gammaClock },
							})),
							game: withNormalizedLifecycle(m, gammaClock).state,
						}),
						gameObservation: () => ({
							observedAtMs: gammaClock,
							market: withNormalizedLifecycle(m, gammaClock),
						}),
						subscribe: () => () => {},
						refresh: async () => {},
						stop: () => {},
					};
				}
				const isClosed = a.conditionId === COND_GAMMA_CLOSED;
				const gammaObj: MarketMakerGameMarket = {
					...revMarket("1Q"),
					conditionId: a.conditionId,
					closed: isClosed,
					acceptingOrders: isClosed,
				};
				return {
					current: () => ({
						conditionId: a.conditionId,
						tokens: TOKENS.map((t) => ({
							...t,
							book: {
								...required(top(t.tokenId, 0.48, 0.5).book),
								observedAtMs: gammaClock,
							},
							// Simulate missing/stale CLOB metadata while Gamma reports closed/acceptingOrders=false
							metadata: null,
						})),
						game: gammaObj.state,
					}),
					gameObservation: () => ({
						observedAtMs: gammaClock,
						market: gammaObj,
					}),
					subscribe: () => () => {},
					refresh: async () => {},
					stop: () => {},
				};
			},
			startJob: (a) => {
				gammaStarted.push(a.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			cancelMarketOrders: async (cid) => {
				gammaOrphans.push(cid);
			},
			captureExecution: () => () => true,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			} as never,
			selectEveryMs: 60_000,
			setTimeout: ((_fn: () => void) =>
				0 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		// Constructor's tick() hit loadFailOnce and left hydratedOnce=false so setExecution(true) retries!
		await drainLaneMicrotasks();
		await gammaLane.setExecution(true);
		expect(gammaStarted).not.toContain(COND_GAMMA_CLOSED);
		expect(gammaStarted).not.toContain(COND_GAMMA_NO_ACCEPT);
		expect(gammaOrphans).toEqual([COND_GAMMA_CLOSED, COND_GAMMA_NO_ACCEPT]);
		expect(runtimeRows.get(COND_GAMMA_CLOSED)?.phase).toBe("finished");
		expect(runtimeRows.get(COND_GAMMA_NO_ACCEPT)?.phase).toBe("spent");

		await gammaLane.stop("handover");

		// Verify setExecution(false, "handover") preserves staged pendingReadyEntries in Postgres (does not disarm).
		await stateStore.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_HANDOVER_STAGE,
			controlRevision: 12,
			configHash: "cfg-gamma",
			plannerDigest: "dig-gamma",
			phase: "prepared",
			eventId: "evt-ho",
			eventSlug: "nba-ho-2026-12-16",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: revNow + 10_000,
			endMs: revNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: revNow - 300_000,
			enteredAtMs: null,
			spentUntilMs: null,
			expiresAt: new Date(revNow + 10_000_000),
		});
		const hoStarted: string[] = [];
		let hoStageGameCb: (() => void) | undefined;
		let hoStagePeriod: string | null = null;
		let hoClock = revNow;
		const makeHoMarket = (): MarketMakerGameMarket => ({
			...revMarket(hoStagePeriod),
			conditionId: COND_HANDOVER_STAGE,
			eventId: "evt-ho",
			eventSlug: "nba-ho-2026-12-16",
		});
		const hoLane = startMarketMakerLane({
			lane: { ...LANE, lane: "candidate-a:ho", maxMarkets: 3 },
			now: () => hoClock,
			stateStore,
			controlStore: { getObservation: async () => null },
			controlRevision: 12,
			configHash: "cfg-gamma",
			plannerDigest: "dig-gamma",
			initialDesiredEnabled: true,
			listUniverse: async () => ({
				markets: [withNormalizedLifecycle(makeHoMarket(), hoClock)],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: () => {
				const m = makeHoMarket();
				return {
					current: () => ({
						conditionId: COND_HANDOVER_STAGE,
						tokens: TOKENS.map((t) => ({
							...t,
							book: {
								...required(top(t.tokenId, 0.48, 0.5).book),
								observedAtMs: hoClock,
							},
							metadata: { ...RULES, observedAtMs: hoClock },
						})),
						game: withNormalizedLifecycle(m, hoClock).state,
					}),
					gameObservation: () => ({
						observedAtMs: hoClock,
						market: withNormalizedLifecycle(m, hoClock),
					}),
					subscribe: () => () => {},
					subscribeGame: (cb) => {
						hoStageGameCb = cb;
						return () => {
							hoStageGameCb = undefined;
						};
					},
					refresh: async () => {},
					stop: () => {},
				};
			},
			startJob: (a) => {
				hoStarted.push(a.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: {
				debug: () => {},
				info: () => {},
				warn: () => {},
				error: () => {},
				child() {
					return this;
				},
			} as never,
			selectEveryMs: 60_000,
			setTimeout: ((_fn: () => void) =>
				0 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await drainLaneMicrotasks();
		hoClock = revNow + 15_000;
		hoStagePeriod = "1Q";
		hoStageGameCb?.();
		expect(hoStarted).toEqual([]);
		await hoLane.setExecution(false, "handover");
		expect(runtimeRows.get(COND_HANDOVER_STAGE)?.phase).toBe("prepared");
		await hoLane.stop("handover");
		expect(runtimeRows.get(COND_HANDOVER_STAGE)?.phase).toBe("prepared");
	});

	it("propagates revision through disable->enable/handover, clears boot-off staged entries, and delays warmPromotionSettled until hydrated", async () => {
		const flushMicrotasks = async () => {
			await drainLaneMicrotasks();
			for (let i = 0; i < 6; i++) await Promise.resolve();
		};
		const makeStore = (
			rows: Map<string, Record<string, unknown>>,
			opts?: { onLoad?: () => Promise<void> | void },
		): import("@/features/algorithms/market-maker/runtime").MakerRuntimeStateStore => ({
			loadState: async (key) => {
				await opts?.onLoad?.();
				return [...rows.values()].filter(
					(r) =>
						r.billingAccountId === key.billingAccountId &&
						r.environment === key.environment &&
						r.algorithmId === key.algorithmId &&
						r.controlRevision === key.controlRevision &&
						r.configHash === key.configHash &&
						r.plannerDigest === key.plannerDigest,
				) as never;
			},
			listActiveForRecovery: async () => [],
			upsertCondition: async (row) => {
				rows.set(row.conditionId, { ...row, updatedAt: new Date() });
			},
			clearActiveForAccount: async () => {
				for (const [k, v] of rows) {
					if (v.phase === "active") {
						rows.set(k, { ...v, phase: "spent", enteredAtMs: null });
					}
				}
			},
			pruneExpired: async () => 0,
		});
		const silentLogger = {
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: () => {},
			child() {
				return this;
			},
		} as never;

		const baseNow = 1_700_400_000_000;
		const makeMarket = (
			conditionId: string,
			period: string | null,
			opts?: { startMs?: number; endMs?: number; ended?: boolean },
		): MarketMakerGameMarket => ({
			conditionId,
			eventId: `evt-${conditionId.slice(0, 8)}`,
			eventSlug: `nba-${conditionId.slice(0, 8)}`,
			marketSlug: `nba-${conditionId.slice(0, 8)}-ml`,
			sportTag: "nba",
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: opts?.ended ?? false,
			tokens: TOKENS,
			tickSize: 0.01,
			outcomeCount: 2,
			liquidityUsd: 50_000,
			bestBid: 0.48,
			bestAsk: 0.5,
			volumeUsd: 20_000,
			endDate: new Date(opts?.endMs ?? baseNow + 3_600_000).toISOString(),
			state: {
				teams: [],
				period,
				ended: opts?.ended ?? false,
				score: null,
				startedAt: new Date(opts?.startMs ?? baseNow + 10_000).toISOString(),
				finishedAt: null,
				sport: "nba",
			},
		});

		// 1. Disable->Enable & Disable->Handover revision propagation + orphan cancel ordering
		const rows1 = new Map<string, Record<string, unknown>>();
		const COND_PREP =
			"0xaaaa2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186731";
		const COND_WARM =
			"0xbbbb2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186732";
		const store1 = makeStore(rows1);
		await store1.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_PREP,
			controlRevision: 1,
			configHash: "cfg-rev",
			plannerDigest: "dig-rev",
			phase: "prepared",
			eventId: "evt-prep",
			eventSlug: "nba-prep",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow + 60_000,
			endMs: baseNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 300_000,
			enteredAtMs: null,
			spentUntilMs: null,
			expiresAt: new Date(baseNow + 10_000_000),
		});
		await store1.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_WARM,
			controlRevision: 1,
			configHash: "cfg-rev",
			plannerDigest: "dig-rev",
			phase: "active",
			eventId: "evt-warm",
			eventSlug: "nba-warm",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow - 600_000,
			endMs: baseNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 900_000,
			enteredAtMs: baseNow - 500_000,
			spentUntilMs: baseNow + 10_000_000,
			expiresAt: new Date(baseNow + 10_000_000),
		});
		const halts1: Array<{ reason: string | null; revision: number }> = [];
		const cancelled1: string[] = [];
		const started1: string[] = [];
		const lane1 = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:disrev",
				maxMarkets: 2,
				config: { ...LANE.config, observationSlots: 3 },
			},
			now: () => baseNow,
			stateStore: store1,
			controlStore: {
				getObservation: async () => ({
					observedRevision: 1,
					leaderEpoch: 1,
					buildSha: "sha",
					stopStatus: "ENABLED",
					observedAt: new Date(),
					haltReason: "night_loss_stop",
					haltNightStartMs: marketMakerNightStartMs(baseNow),
					haltRevision: 1,
					haltRiskStartMs: null,
					haltLossBudgetUsd: null,
				}),
				setHaltState: async (_k, h) => {
					halts1.push({ reason: h.reason, revision: h.revision });
				},
			},
			controlRevision: 1,
			configHash: "cfg-rev",
			plannerDigest: "dig-rev",
			listUniverse: async () => ({
				markets: [
					withNormalizedLifecycle(
						makeMarket(COND_PREP, null, { startMs: baseNow + 60_000 }),
						baseNow,
					),
				],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (a) => ({
				current: () => ({
					conditionId: a.conditionId,
					tokens: TOKENS.map((t) => ({
						...t,
						book: {
							...required(top(t.tokenId, 0.48, 0.5).book),
							observedAtMs: baseNow,
						},
						metadata: { ...RULES, observedAtMs: baseNow },
					})),
					game: makeMarket(a.conditionId, null, { startMs: baseNow + 60_000 })
						.state,
				}),
				subscribe: () => () => {},
				refresh: async () => {},
				stop: () => {},
			}),
			startJob: (a) => {
				started1.push(a.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			cancelMarketOrders: async (cid) => {
				cancelled1.push(cid);
			},
			captureExecution: () => () => true,
			logger: silentLogger,
			selectEveryMs: 60_000,
			setTimeout: (() =>
				1 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await flushMicrotasks();
		await lane1.setExecution(false, "cancel_orders", 2);
		await flushMicrotasks();
		expect(cancelled1).toEqual([COND_WARM]);
		expect(rows1.get(COND_WARM)?.phase).toBe("spent");
		expect(rows1.get(COND_PREP)?.phase).toBe("prepared");
		expect(rows1.get(COND_PREP)?.controlRevision).toBe(2);
		expect(halts1).toContainEqual({ reason: "night_loss_stop", revision: 2 });

		// Enable at same rev 2 then handover: COND_PREP stays at r2 and COND_WARM never starts.
		await lane1.setExecution(true, "cancel_orders", 2);
		await lane1.stop("handover");
		expect(started1).toEqual([]);
		expect(rows1.get(COND_PREP)?.phase).toBe("prepared");
		expect(rows1.get(COND_PREP)?.controlRevision).toBe(2);

		// Also verify direct disable("cancel_orders", 2) -> stop("handover") stamps COND_PREP at r2.
		const rows1b = new Map<string, Record<string, unknown>>([
			[
				COND_PREP,
				{ ...rows1.get(COND_PREP), controlRevision: 1, phase: "prepared" },
			],
		]);
		const lane1b = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:disho",
				maxMarkets: 1,
				config: { ...LANE.config, observationSlots: 2 },
			},
			now: () => baseNow,
			stateStore: makeStore(rows1b),
			controlStore: { getObservation: async () => null },
			controlRevision: 1,
			configHash: "cfg-rev",
			plannerDigest: "dig-rev",
			listUniverse: async () => ({
				markets: [
					withNormalizedLifecycle(
						makeMarket(COND_PREP, null, { startMs: baseNow + 60_000 }),
						baseNow,
					),
				],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (a) => ({
				current: () => ({
					conditionId: a.conditionId,
					tokens: TOKENS.map((t) => ({
						...t,
						book: {
							...required(top(t.tokenId, 0.48, 0.5).book),
							observedAtMs: baseNow,
						},
						metadata: { ...RULES, observedAtMs: baseNow },
					})),
					game: makeMarket(a.conditionId, null, { startMs: baseNow + 60_000 })
						.state,
				}),
				subscribe: () => () => {},
				refresh: async () => {},
				stop: () => {},
			}),
			startJob: () => ({ state: () => "resting", stop: async () => {} }),
			captureExecution: () => () => true,
			logger: silentLogger,
			selectEveryMs: 60_000,
			setTimeout: (() =>
				1 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await flushMicrotasks();
		await lane1b.setExecution(false, "cancel_orders", 2);
		await lane1b.stop("handover");
		expect(rows1b.get(COND_PREP)?.phase).toBe("prepared");
		expect(rows1b.get(COND_PREP)?.controlRevision).toBe(2);

		// 2. Boot Off-flip clears staged pendingReadyEntries so stale mid-game markets do not admit later
		const COND_BOOT_OFF =
			"0xcccc2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186733";
		const rows2 = new Map<string, Record<string, unknown>>();
		let bootOffPeriod: string | null = null;
		let bootOffClock = baseNow;
		let bootOffGameCb: (() => void) | undefined;
		const started2: string[] = [];
		const makeBootOffMarket = () =>
			makeMarket(COND_BOOT_OFF, bootOffPeriod, { startMs: baseNow + 10_000 });
		const lane2 = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:bootoff",
				maxMarkets: 1,
				config: { ...LANE.config, observationSlots: 2 },
			},
			now: () => bootOffClock,
			stateStore: makeStore(rows2),
			controlStore: { getObservation: async () => null },
			controlRevision: 1,
			configHash: "cfg-bootoff",
			plannerDigest: "dig-bootoff",
			initialDesiredEnabled: true,
			listUniverse: async () => ({
				markets: [withNormalizedLifecycle(makeBootOffMarket(), bootOffClock)],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: () => ({
				current: () => ({
					conditionId: COND_BOOT_OFF,
					tokens: TOKENS.map((t) => ({
						...t,
						book: {
							...required(top(t.tokenId, 0.48, 0.5).book),
							observedAtMs: bootOffClock,
						},
						metadata: { ...RULES, observedAtMs: bootOffClock },
					})),
					game: withNormalizedLifecycle(makeBootOffMarket(), bootOffClock)
						.state,
				}),
				gameObservation: () => ({
					observedAtMs: bootOffClock,
					market: withNormalizedLifecycle(makeBootOffMarket(), bootOffClock),
				}),
				subscribe: () => () => {},
				subscribeGame: (cb) => {
					bootOffGameCb = cb;
					return () => {
						bootOffGameCb = undefined;
					};
				},
				refresh: async () => {},
				stop: () => {},
			}),
			startJob: (a) => {
				started2.push(a.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			captureExecution: () => () => true,
			logger: silentLogger,
			selectEveryMs: 60_000,
			setTimeout: (() =>
				1 as unknown as ReturnType<
					typeof setTimeout
				>) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await flushMicrotasks();
		// Market crosses live while !hasSeenExecutionSet -> staged in pendingReadyEntries.
		bootOffClock = baseNow + 15_000;
		bootOffPeriod = "1Q";
		bootOffGameCb?.();
		expect(started2).toEqual([]);
		await lane2.setExecution(false, "cancel_orders", 2);
		expect(rows2.get(COND_BOOT_OFF)?.phase).toBe("disarmed");
		await lane2.setExecution(true, "cancel_orders", 3);
		expect(started2).toEqual([]);
		await lane2.stop("handover");

		// 3a. Transient loadState failure retry in tick() must keep warmPromotionSettled=false until hydrated promotion runs
		const COND_ENDED =
			"0xdddd2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186734";
		const COND_KICK_PREP =
			"0xeeee2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186735";
		const rows3a = new Map<string, Record<string, unknown>>();
		let loadFail3a = true;
		const store3a = makeStore(rows3a, {
			onLoad: async () => {
				if (loadFail3a) {
					loadFail3a = false;
					throw new Error("transient_read_error");
				}
			},
		});
		await store3a.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_ENDED,
			controlRevision: 1,
			configHash: "cfg-3a",
			plannerDigest: "dig-3a",
			phase: "active",
			eventId: "evt-ended",
			eventSlug: "nba-ended",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow - 7_200_000,
			endMs: baseNow + 60_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 7_500_000,
			enteredAtMs: baseNow - 7_100_000,
			spentUntilMs: baseNow + 10_000_000,
			expiresAt: new Date(baseNow + 10_000_000),
		});
		await store3a.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_KICK_PREP,
			controlRevision: 1,
			configHash: "cfg-3a",
			plannerDigest: "dig-3a",
			phase: "prepared",
			eventId: `evt-${COND_KICK_PREP.slice(0, 8)}`,
			eventSlug: `nba-${COND_KICK_PREP.slice(0, 8)}`,
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow + 10_000,
			endMs: baseNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 300_000,
			enteredAtMs: null,
			spentUntilMs: null,
			expiresAt: new Date(baseNow + 10_000_000),
		});
		let kick3aPeriod: string | null = null;
		let kick3aClock = baseNow;
		let kick3aGameCb: (() => void) | undefined;
		let tick3a: (() => void) | undefined;
		let releaseRisk3a!: () => void;
		let pauseNextRiskRead3a = false;
		const started3a: string[] = [];
		const cancelled3a: string[] = [];
		const lane3a = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:retry3a",
				maxMarkets: 1,
				config: { ...LANE.config, observationSlots: 2 },
				risk: {
					canaryStartMs: baseNow - 86_400_000,
					nightLossStopUsd: 30,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 200,
				},
			},
			now: () => kick3aClock,
			stateStore: store3a,
			controlStore: { getObservation: async () => null },
			controlRevision: 1,
			configHash: "cfg-3a",
			plannerDigest: "dig-3a",
			initialDesiredEnabled: true,
			readRisk: async () => {
				if (pauseNextRiskRead3a) {
					pauseNextRiskRead3a = false;
					await new Promise<void>((resolve) => {
						releaseRisk3a = resolve;
					});
				}
				return {
					nightStartMs: marketMakerNightStartMs(kick3aClock),
					nightLossUsd: 0,
					totalLossUsd: 0,
					openCostUsd: 0,
					openMarkets: 0,
					unsettledFills: 0,
				};
			},
			listUniverse: async () => ({
				markets: [
					withNormalizedLifecycle(
						makeMarket(COND_KICK_PREP, kick3aPeriod, {
							startMs: baseNow + 10_000,
						}),
						kick3aClock,
					),
				],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (a) => {
				const isEnded = a.conditionId === COND_ENDED;
				const m = isEnded
					? makeMarket(COND_ENDED, "Final", {
							startMs: baseNow - 7_200_000,
							ended: true,
						})
					: makeMarket(COND_KICK_PREP, kick3aPeriod, {
							startMs: baseNow + 10_000,
						});
				return {
					current: () => ({
						conditionId: a.conditionId,
						tokens: TOKENS.map((t) => ({
							...t,
							book: {
								...required(top(t.tokenId, 0.48, 0.5).book),
								observedAtMs: kick3aClock,
							},
							metadata: { ...RULES, observedAtMs: kick3aClock },
						})),
						game: isEnded
							? m.state
							: withNormalizedLifecycle(m, kick3aClock).state,
					}),
					gameObservation: () => ({
						observedAtMs: kick3aClock,
						market: isEnded ? m : withNormalizedLifecycle(m, kick3aClock),
					}),
					subscribe: () => () => {},
					subscribeGame: (cb) => {
						if (!isEnded) kick3aGameCb = cb;
						return () => {
							if (!isEnded) kick3aGameCb = undefined;
						};
					},
					refresh: async () => {},
					stop: () => {},
				};
			},
			startJob: (a) => {
				started3a.push(a.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			cancelMarketOrders: async (cid) => {
				cancelled3a.push(cid);
			},
			captureExecution: () => () => true,
			logger: silentLogger,
			selectEveryMs: 60_000,
			setTimeout: ((fn: () => void) => {
				tick3a = fn;
				return 1 as unknown as ReturnType<typeof setTimeout>;
			}) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await flushMicrotasks();
		// Attempt 1 failed inside ensureHydrated() on boot tick; enable retries hydration.
		loadFail3a = true;
		await lane3a.setExecution(true);
		expect(started3a).toEqual([]);
		// On retry tick, pause at readRisk() after ensureHydrated succeeds so COND_KICK_PREP fires kickoff mid-await.
		pauseNextRiskRead3a = true;
		tick3a?.();
		await flushMicrotasks();
		kick3aClock = baseNow + 15_000;
		kick3aPeriod = "1Q";
		kick3aGameCb?.();
		expect(rows3a.get(COND_KICK_PREP)?.phase).toBe("prepared");
		releaseRisk3a();
		await flushMicrotasks();
		expect(cancelled3a).toEqual([COND_ENDED]);
		expect(rows3a.get(COND_ENDED)?.phase).toBe("finished");
		expect(started3a).toEqual([COND_KICK_PREP]);
		await lane3a.stop("handover");

		// 3b. getObservation transient failure prevents warm active start until retry hydrates sticky halt
		const rows3b = new Map<string, Record<string, unknown>>();
		const store3b = makeStore(rows3b);
		const COND_WARM_3B =
			"0xffff2abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186736";
		await store3b.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_WARM_3B,
			controlRevision: 1,
			configHash: "cfg-3b",
			plannerDigest: "dig-3b",
			phase: "active",
			eventId: "evt-3b",
			eventSlug: "nba-3b",
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow - 600_000,
			endMs: baseNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 900_000,
			enteredAtMs: baseNow - 500_000,
			spentUntilMs: baseNow + 10_000_000,
			expiresAt: new Date(baseNow + 10_000_000),
		});
		let obsCalls3b = 0;
		let tick3b: (() => void) | undefined;
		const started3b: string[] = [];
		const cancelled3b: string[] = [];
		const lane3b = startMarketMakerLane({
			lane: { ...LANE, lane: "candidate-a:retry3b", maxMarkets: 1 },
			now: () => baseNow,
			stateStore: store3b,
			controlStore: {
				getObservation: async () => {
					obsCalls3b += 1;
					if (obsCalls3b <= 2) {
						throw new Error("transient_obs_error");
					}
					return {
						observedRevision: 1,
						leaderEpoch: 1,
						buildSha: "sha",
						stopStatus: "ENABLED",
						observedAt: new Date(),
						haltReason: "night_loss_stop",
						haltNightStartMs: marketMakerNightStartMs(baseNow),
						haltRevision: 1,
						haltRiskStartMs: null,
						haltLossBudgetUsd: null,
					};
				},
			},
			controlRevision: 1,
			configHash: "cfg-3b",
			plannerDigest: "dig-3b",
			listUniverse: async () => ({
				markets: [],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: () => {
				throw new Error("warm-active under sticky halt must not boot feed");
			},
			startJob: (a) => {
				started3b.push(a.conditionId);
				return { state: () => "resting", stop: async () => {} };
			},
			cancelMarketOrders: async (cid) => {
				cancelled3b.push(cid);
			},
			captureExecution: () => () => true,
			logger: silentLogger,
			selectEveryMs: 60_000,
			setTimeout: ((fn: () => void) => {
				tick3b = fn;
				return 1 as unknown as ReturnType<typeof setTimeout>;
			}) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await flushMicrotasks();
		await lane3b.setExecution(true);
		expect(started3b).toEqual([]);
		tick3b?.();
		await flushMicrotasks();
		expect(started3b).toEqual([]);
		expect(cancelled3b).toEqual([COND_WARM_3B]);
		expect(rows3b.get(COND_WARM_3B)?.phase).toBe("spent");
		await lane3b.stop("handover");

		// 3c. tick() returns before fill() when !hydratedOnce so cold markets cannot fill observationSlots before retry restores prepared rows
		const COND_PERSISTED_3C =
			"0x11112abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186737";
		const COND_NEW_3C =
			"0x22222abb2ff3d4a8b7c867d46c3dcc577f46c5de67e105b8062189d2d7186738";
		const rows3c = new Map<string, Record<string, unknown>>();
		let loadFail3c = true;
		const store3c = makeStore(rows3c, {
			onLoad: async () => {
				if (loadFail3c) {
					loadFail3c = false;
					throw new Error("transient_read_error_3c");
				}
			},
		});
		await store3c.upsertCondition({
			billingAccountId: LANE.billingAccountId,
			environment: "candidate-a",
			algorithmId: "poly.market-maker.two-sided",
			conditionId: COND_PERSISTED_3C,
			controlRevision: 1,
			configHash: "cfg-3c",
			plannerDigest: "dig-3c",
			phase: "prepared",
			eventId: `evt-${COND_PERSISTED_3C.slice(0, 8)}`,
			eventSlug: `nba-${COND_PERSISTED_3C.slice(0, 8)}`,
			sportTag: "nba",
			requiresLivePeriod: false,
			startMs: baseNow + 20_000,
			endMs: baseNow + 3_600_000,
			tokens: TOKENS,
			armedAtMs: baseNow - 300_000,
			enteredAtMs: null,
			spentUntilMs: null,
			expiresAt: new Date(baseNow + 10_000_000),
		});
		const feedCreated3c: string[] = [];
		let tick3c: (() => void) | undefined;
		const lane3c = startMarketMakerLane({
			lane: {
				...LANE,
				lane: "candidate-a:retry3c",
				maxMarkets: 1,
				config: { ...LANE.config, observationSlots: 1 },
			},
			now: () => baseNow,
			stateStore: store3c,
			controlStore: { getObservation: async () => null },
			controlRevision: 1,
			configHash: "cfg-3c",
			plannerDigest: "dig-3c",
			listUniverse: async () => ({
				markets: [
					withNormalizedLifecycle(
						makeMarket(COND_NEW_3C, null, { startMs: baseNow + 60_000 }),
						baseNow,
					),
					withNormalizedLifecycle(
						makeMarket(COND_PERSISTED_3C, null, { startMs: baseNow + 20_000 }),
						baseNow,
					),
				],
				truncatedByType: {},
				pageCapRows: 2500,
			}),
			listGameMarkets: async () => [],
			readConditionTokens: async () => TOKENS,
			createFeed: (a) => {
				feedCreated3c.push(a.conditionId);
				return {
					current: () => ({
						conditionId: a.conditionId,
						tokens: TOKENS.map((t) => ({
							...t,
							book: {
								...required(top(t.tokenId, 0.48, 0.5).book),
								observedAtMs: baseNow,
							},
							metadata: { ...RULES, observedAtMs: baseNow },
						})),
						game: makeMarket(a.conditionId, null, {
							startMs:
								a.conditionId === COND_PERSISTED_3C
									? baseNow + 20_000
									: baseNow + 60_000,
						}).state,
					}),
					subscribe: () => () => {},
					refresh: async () => {},
					stop: () => {},
				};
			},
			startJob: () => ({ state: () => "resting", stop: async () => {} }),
			captureExecution: () => () => true,
			logger: silentLogger,
			selectEveryMs: 60_000,
			setTimeout: ((fn: () => void) => {
				tick3c = fn;
				return 1 as unknown as ReturnType<typeof setTimeout>;
			}) as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as typeof globalThis.clearTimeout,
		});
		await flushMicrotasks();
		expect(feedCreated3c).toEqual([]);
		expect(rows3c.has(COND_NEW_3C)).toBe(false);
		tick3c?.();
		await flushMicrotasks();
		expect(feedCreated3c).toEqual([COND_PERSISTED_3C]);
		expect(rows3c.get(COND_PERSISTED_3C)?.phase).toBe("prepared");
		expect(rows3c.has(COND_NEW_3C)).toBe(false);
		await lane3c.stop("handover");
	});
});
