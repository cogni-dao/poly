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
	buildMarketMakerSlateSnapshot,
	chooseMarketMakerSlotYield,
	classifyObservationCondition,
	createMarketMakerDecider,
	createMarketMakerFactsFeed,
	evaluateCandidateObservation,
	evaluateInitialBatchDispatch,
	gameFromState,
	gamePollPhaseMs,
	isMarketMakerSessionIdle,
	listLiveCanaryMarkets,
	listLiveNbaMoneylines,
	listLiveNbaMoneylinesAndTotals,
	listLiveSoccerTeamWinsAndSpreads,
	MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS,
	MARKET_MAKER_LIVE_SLATE_MAX_MARKETS,
	MARKET_MAKER_SCHEDULE_DRIFT_MAX_MS,
	MARKET_MAKER_SLATE_MAX_MARKETS,
	MARKET_MAKER_TRANSIENT_BOOK_GRACE_REASONS,
	type MarketMakerBookUpdate,
	type MarketMakerGameMarket,
	type MarketMakerSessionHoldings,
	marketMakerAssignment,
	marketMakerSlateSize,
	planMarketMakerSlate,
	selectLiveNbaMoneyline,
	startMarketMakerLane,
} from "@/features/algorithms/market-maker/runtime";
import type { MarketMakerSlateSnapshot } from "@/features/algorithms/market-maker/runtime/lane/slate";
import { makerConfigHash } from "@/features/algorithms/market-maker/twin/version-key";
import {
	type AssignmentGuardLimits,
	type AssignmentRiskReading,
	assignmentRiskStop,
	createAssignmentRiskGuard,
	createAssignmentRiskReader,
	guardNightStartMs,
	measureAssignmentRisk,
	slotCapacityUsd,
} from "@/features/assignment-guards";
import type { MakerEntry, WriteMakerEntry } from "@/ports";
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

describe("Gamma suspended-period lifecycle (bug.5323)", () => {
	const base = {
		requiresLivePeriod: false,
		ended: false,
		live: true,
		startedAt: "2026-12-23T10:00:00Z",
		nowMs: Date.parse("2026-12-23T12:00:00Z"),
	} as const;

	it("classifies a suspended match (period SUS, live true, ended false) as terminal, as it does SUSP", () => {
		for (const period of ["SUS", "sus", " SUS ", "SUSP"]) {
			expect(
				classifyGammaMarketLifecycle({ ...base, period }).lifecyclePhase,
			).toBe("terminal");
		}
	});

	it("keeps a running match live", () => {
		expect(
			classifyGammaMarketLifecycle({ ...base, period: "S2" }).lifecyclePhase,
		).toBe("live");
	});
});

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
			{ ...valid, engineVersion: "v99" },
			{ ...valid, engineVersion: "v2", gamma: 0.5 },
			{ ...valid, engineVersion: "v3", maxHedgePairSum: 0.98 },
			{ ...valid, engineVersion: "v2", maxHedgePairSum: 0.98 },
			{ ...valid, engineVersion: "v2", cancelP95Ms: 1000 },
			{ ...valid, engineVersion: "v2", filledLegPauseMs: 0 },
			{ ...valid, engineVersion: "v2", requoteTicks: 0 },
			{ ...valid, engineVersion: "v2", velocityPauseCents: 3 },
			{ ...valid, engineVersion: "v2", skewSharesPerTick: 10 },
			{ ...valid, engineVersion: "v2", takerHedgeBandShares: 0 },
			{ ...valid, postScorePauseMs: -1 },
			{ ...valid, postScorePauseMs: 60_001 },
			{ ...valid, postScorePauseMs: 100.5 },
			{ ...valid, depthCollapsePauseMs: -1 },
			{ ...valid, depthCollapsePauseMs: 3_001 },
			{ ...valid, depthCollapsePauseMs: 100.5 },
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
			{
				engineVersion: "v2",
				minHalfSpreadCents: 2,
				postScorePauseMs: 10_000,
				minFairPrice: 0.2,
				maxFairPrice: 0.8,
				maxUnhedgedCostUsd: 20,
				maxHedgePairSum: 0.98,
				hedgeCapBasis: "unmatched",
			},
			{ postScorePauseMs: 0 },
			{ postScorePauseMs: 60_000 },
			{ depthCollapsePauseMs: 0 },
			{ depthCollapsePauseMs: 2_000 },
			{ depthCollapsePauseMs: 3_000 },
			{ engineVersion: "v2", depthCollapsePauseMs: 2_000 },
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
		restored?: MakerEntry | MakerEntry[];
		refresh?: (id: string) => Promise<void>;
		observationSlots?: number;
		maxMarkets: number;
		live: readonly MarketMakerGameMarket[];
		listFails?: { value: boolean };
		tokensUnreadable?: ReadonlySet<string>;
		stopRejects?: ReadonlySet<string>;
		onStop?: (id: string) => Promise<void>;
		startLive?: boolean;
		/** bug.5218: a delayed journal write and a control fence the test can age. */
		journal?: {
			write: WriteMakerEntry;
			controlFresh: { value: boolean };
			revision?: { value: number | undefined };
			/** bug.5249: the control fence's Off-at-revision read; unset = never skip. */
			disabled?: (revision: number) => boolean;
		};
		risk?: AssignmentGuardLimits;
		readRisk?: () => Promise<AssignmentRiskReading>;
		/** bug.5202: each job's ownership read; unset = the job has none (unknown). */
		holdings?: (id: string) => MarketMakerSessionHoldings;
		firstEntryWindowMs?: number;
		/** task.1791071225: `live` lets a never-armed lane enter a game in play. */
		entryPhase?: "live";
		/** Games began this long ago, already in 1H (default: start in two minutes); negative = not started. */
		startedAgoMs?: number | ((index: number) => number);
		/** Period of a game in play (default 1H). */
		livePeriod?: string;
		omitStopReason?: boolean;
		market?:
			| typeof LANE.market
			| { kind: "live_soccer_then_nba" }
			| { kind: "live_nba_moneyline_and_total" };
	}) {
		const nowRef = { ms: SLATE_NOW };
		const timers: Array<() => void> = [];
		const started: string[] = [];
		/** What each session was launched with: its entry batch and retained orders. */
		const launches: Array<{
			conditionId: string;
			initialBatch: boolean;
			retained: ReadonlyMap<string, unknown> | undefined;
		}> = [];
		const stopped: string[] = [];
		const ended = new Set<string>();
		const lines: Array<Record<string, unknown>> = [];
		const slateSnapshots: MarketMakerSlateSnapshot[] = [];
		const callbacks = new Map<string, () => void>();
		const fences: Array<() => boolean> = [];
		const batches: Array<{
			allowsDispatch: () => boolean;
			waitsForControl?: () => boolean;
			committed?: Promise<boolean>;
			onAccepted?: () => Promise<boolean>;
		}> = [];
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
			/** bug.5294: optional stopReason returned by fake job handle. */
			stopReason: undefined as string | null | undefined,
			gameGapLimitMs: 20_000,
			captureNull: false,
			/** bug.5292: the CLOB metadata flag, and a metadata read that fails. */
			accepting: true,
			noMetadata: false,
			/** bug.5317: a scan waits here; tests hold it to flip the switch mid-scan. */
			scanGate: Promise.resolve() as Promise<void>,
			tokensGate: Promise.resolve() as Promise<void>,
			/** bug.5291: the control read is stale and nothing else. */
			controlStale: false,
			/** bug.5291: the stopped job's first batch placed nothing. */
			firstBatchPending: true,
		};
		const tokens = [
			{ tokenId: TOKEN_A, outcome: "A" },
			{ tokenId: TOKEN_B, outcome: "B" },
		];
		const agoMs = (i: number) =>
			typeof opts.startedAgoMs === "function"
				? opts.startedAgoMs(i)
				: opts.startedAgoMs;
		let feedsCreated = 0;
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
						new Date(
							agoMs(i) === undefined
								? SLATE_NOW + 120_000
								: SLATE_NOW - (agoMs(i) as number),
						).toISOString(),
						(agoMs(i) !== undefined && (agoMs(i) as number) >= 0) ||
							opts.startLive
							? (opts.livePeriod ?? "1H")
							: "NS",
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
			...(opts.restored || opts.journal
				? {
						...(opts.restored
							? {
									restoreEntries: Array.isArray(opts.restored)
										? opts.restored
										: [opts.restored],
								}
							: {}),
						entryJournal: {
							revision: () =>
								opts.journal?.revision ? opts.journal.revision.value : 1,
							buildSha: "build",
							scope: {
								billingAccountId: LANE.billingAccountId,
								environment: "candidate-a",
								algorithmId: "poly.market-maker.two-sided",
								configHash: "policy",
								plannerDigest: "planner",
							},
							write: opts.journal?.write ?? (async () => "written" as const),
							...(opts.journal?.disabled
								? { disabled: opts.journal.disabled }
								: {}),
						},
					}
				: {}),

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
					observationSlots: opts.observationSlots ?? opts.maxMarkets,
					...(opts.firstEntryWindowMs === undefined
						? {}
						: { firstEntryWindowMs: opts.firstEntryWindowMs }),
					...(opts.entryPhase === undefined
						? {}
						: { entryPhase: opts.entryPhase }),
				},
			},
			// story.5046: the assignment guard is built from the lane's limits.
			...(opts.risk
				? {
						guard: createAssignmentRiskGuard({
							limits: opts.risk,
							...(opts.readRisk ? { read: opts.readRisk } : {}),
						}),
					}
				: {}),
			listGameMarkets: async () =>
				candidates.map((m) => withNormalizedLifecycle(m, nowRef.ms)),
			listUniverse: async () => {
				if (opts.listFails?.value) throw new TypeError("gamma down");
				await scenario.scanGate;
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
			readConditionTokens: async (id) => {
				await scenario.tokensGate;
				return opts.tokensUnreadable?.has(id) ? null : tokens;
			},
			createFeed: (assignment) => {
				feedsCreated += 1;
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
							metadata: scenario.noMetadata
								? undefined
								: {
										...RULES,
										acceptingOrders: scenario.accepting,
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
					refresh: async () => opts.refresh?.(assignment.conditionId),
					bookQuality: () => scenario.bookQuality,
				};
			},
			startJob: (assignment, _facts, initialBatch, adoptRestingOrders) => {
				started.push(assignment.conditionId);
				launches.push({
					conditionId: assignment.conditionId,
					initialBatch: Boolean(initialBatch),
					retained: adoptRestingOrders,
				});
				if (initialBatch) {
					batches.push(initialBatch);
					fences.push(() => required(initialBatch).allowsDispatch());
				}
				const readHoldings = opts.holdings;
				return {
					state: () => (scenario.jobStopped ? "stopped" : "resting"),
					firstBatchPending: () => scenario.firstBatchPending,
					...(opts.omitStopReason
						? {}
						: { stopReason: () => scenario.stopReason ?? null }),
					...(readHoldings
						? { holdings: () => readHoldings(assignment.conditionId) }
						: {}),
					stop: async () => {
						stopped.push(assignment.conditionId);
						if (opts.stopRejects?.has(assignment.conditionId))
							throw new Error("cancel failed");
						await opts.onStop?.(assignment.conditionId);
					},
				};
			},
			captureExecution: () => {
				if (scenario.captureNull) return null;
				const captured = controlEpoch;
				return () =>
					captured === controlEpoch &&
					(opts.journal?.controlFresh.value ?? true);
			},
			controlStale: () => scenario.controlStale,
			onSlate: (snapshot) => {
				slateSnapshots.push(snapshot);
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
		/** Only these markets go live now; the others stay pregame. */
		const transitionOnly = async (only: readonly string[]) => {
			nowRef.ms += 1_000;
			for (const candidate of candidates)
				if (only.includes(candidate.conditionId)) candidate.state.period = "1H";
			for (const id of only) callbacks.get(id)?.();
			await tick();
		};
		const begin = async () => {
			await prepare();
			await transition();
		};
		const control = async (enabled: boolean) => {
			controlEpoch += 1;
			await lane.setExecution(enabled);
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
			launches,
			stopped,
			ended,
			lines,
			slateSnapshots,
			run,
			phase,
			begin,
			prepare,
			transition,
			transitionOnly,
			control,
			fences,
			batches,
			candidates,
			scenario,
			poll,
			observed: () => [...callbacks.keys()],
			feedsCreated: () => feedsCreated,
		};
	}

	// bug.5292 / bug.5305 (market-maker-entry-policy, "One rule for a game in play
	// after a restart"): restore is keep's rule, and a full slate holds a record.
	describe("restore uses keep's rule (bug.5292, bug.5305)", () => {
		const record = (conditionId: string, i = 0): MakerEntry => ({
			conditionId,
			revision: 1,
			phase: "active",
			eventId: `event-${conditionId}`,
			eventSlug: `soccer-team${i}-other${i}-2026-12-11`,
			sport: "soccer",
			requiresLivePeriod: true,
			startMs: SLATE_NOW + 120000,
			endMs: SLATE_NOW + 7200000,
			tokens: [
				{ tokenId: TOKEN_A, outcome: "A" },
				{ tokenId: TOKEN_B, outcome: "B" },
			],
			armedAtMs: SLATE_NOW - 10000,
			enteredAtMs: SLATE_NOW - 1000 - i,
			expiresAtMs: SLATE_NOW + 7200000,
		});
		const restoreRow = (h: ReturnType<typeof slateLane>, id: string) =>
			h.slateSnapshots.at(-1)?.restore?.find((row) => row.conditionId === id);

		it("restores a Crint-shaped game: no ended value, no period, a past start, CLOB accepting", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
			});
			const c = required(h.candidates[0]);
			c.state = {
				...c.state,
				ended: undefined,
				period: null,
				startedAt: new Date(SLATE_NOW - 3_600_000).toISOString(),
			} as unknown as typeof c.state;
			await h.lane.recoveryReady;
			expect(h.lane.recoveryMarkets().has(id)).toBe(true);
			await h.prepare();
			expect(h.started).toEqual([id]);
			expect(restoreRow(h, id)).toEqual(
				expect.objectContaining({
					outcome: "adopted",
					reason: "no_over_signal",
				}),
			);
			await h.lane.stop("handover");
		});

		it("restores a game in a resumable DELAYED period and never spends it: the planner refuses game_over", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				livePeriod: "DELAYED",
				restored: record(id),
			});
			await h.lane.recoveryReady;
			expect(h.lane.recoveryMarkets().has(id)).toBe(true);
			await h.prepare();
			await h.run();
			await h.run();
			expect(h.started).toEqual([id]);
			expect(h.phase("entry_recovery_dropped")).toEqual([]);
			expect(h.phase("entry_recovery_rejected")).toEqual([]);
			await h.lane.stop("handover");
		});

		it("defers an ended game at boot without failing the enable, then drops it over_signal on the second over tick", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
			});
			h.ended.add(id);
			await h.lane.recoveryReady;
			expect(h.lane.recoveryMarkets().has(id)).toBe(true);
			expect(h.phase("entry_recovery_rejected")).toEqual([]);
			expect(h.phase("entry_recovery_deferred").map((l) => l.reason)).toEqual([
				"restored",
			]);
			await expect(h.lane.setExecution(true)).resolves.not.toThrow();
			for (let i = 0; i < 3; i++) await h.run();
			expect(h.started).toEqual([]);
			expect(h.phase("entry_recovery_dropped").map((l) => l.reason)).toEqual([
				"over_signal",
			]);
			await h.lane.stop("handover");
		});

		it("holds a deferred record through one over tick (a flicker) and adopts it when the signal clears", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
			});
			h.scenario.accepting = false;
			await h.lane.recoveryReady;
			expect(h.lane.recoveryMarkets().has(id)).toBe(true);
			await h.lane.setExecution(true);
			await h.run();
			expect(h.phase("entry_recovery_dropped")).toEqual([]);
			h.scenario.accepting = true;
			await h.run();
			expect(h.started).toEqual([id]);
			expect(h.phase("entry_recovery_dropped")).toEqual([]);
			expect(restoreRow(h, id)).toEqual(
				expect.objectContaining({ outcome: "adopted", reason: "ended_false" }),
			);
			await h.lane.stop("handover");
		});

		it("drops a deferred record when CLOB acceptingOrders stays false for two ticks", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
			});
			h.scenario.accepting = false;
			await h.lane.recoveryReady;
			await h.lane.setExecution(true);
			for (let i = 0; i < 3; i++) await h.run();
			expect(h.started).toEqual([]);
			expect(h.phase("entry_recovery_dropped").map((l) => l.reason)).toEqual([
				"over_signal",
			]);
			await h.lane.stop("handover");
		});

		it("keeps a record whose token metadata cannot be read deferred, never restored", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
			});
			h.scenario.noMetadata = true;
			await h.lane.recoveryReady;
			expect(h.lane.recoveryMarkets().has(id)).toBe(true);
			await h.lane.setExecution(true);
			await h.run();
			expect(h.started).toEqual([]);
			expect(h.phase("entry_recovery_dropped")).toEqual([]);
			await h.lane.stop("handover");
		});

		it("holds records above the slate at boot as slate_full, then adopts one on the tick a slot frees", async () => {
			const live = games.slice(0, 2);
			const [a, b] = live.map((g) => g.conditionId) as [string, string];
			const h = slateLane({
				maxMarkets: 1,
				observationSlots: 2,
				live,
				startLive: true,
				restored: [record(a, 0), record(b, 1)],
			});
			await h.lane.recoveryReady;
			expect([...h.lane.recoveryMarkets().keys()]).toEqual([a, b]);
			expect(h.phase("entry_recovery_rejected")).toEqual([]);
			await h.prepare();
			expect(h.started).toEqual([a]);
			await h.run();
			expect(restoreRow(h, b)).toEqual(
				expect.objectContaining({ outcome: "deferred", reason: "slate_full" }),
			);
			// A's game ends: its session stops after keep's two over ticks and frees
			// the slot; B is adopted on that tick, before fill() admits a newcomer.
			h.ended.add(a);
			for (let i = 0; i < 4; i++) await h.run();
			expect(h.started).toEqual([a, b]);
			expect(h.phase("entry_recovery_dropped")).toEqual([]);
			expect(restoreRow(h, b)).toEqual(
				expect.objectContaining({ outcome: "adopted" }),
			);
			await h.lane.stop("handover");
		});
		// bug.5306 (algorithm-account-lifecycle, Config while On): one restore path.
		it("a same-revision restart defers the record, then adopts it with an empty retained map: the old orders are cancelled and the game requotes", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
			});
			await h.lane.recoveryReady;
			expect(h.started).toEqual([]);
			expect(h.phase("entry_recovery_deferred")).toEqual([
				expect.objectContaining({ condition_id: id }),
			]);
			// The handle names the market with nothing retained.
			expect(h.lane.recoveryMarkets()).toEqual(new Map([[id, new Map()]]));
			await h.prepare();
			expect(h.launches).toEqual([
				{ conditionId: id, initialBatch: false, retained: new Map() },
			]);
			expect(restoreRow(h, id)).toEqual(
				expect.objectContaining({ outcome: "adopted" }),
			);
			await h.lane.stop("handover");
		});

		it("Off marks an adopted restore row dropped control_off, so a later On that restores nothing never shows it adopted (bug.5306)", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
			});
			await h.lane.recoveryReady;
			await h.prepare();
			expect(restoreRow(h, id)).toEqual(
				expect.objectContaining({ outcome: "adopted" }),
			);
			await h.lane.setExecution(false);
			expect(restoreRow(h, id)).toEqual(
				expect.objectContaining({ outcome: "dropped", reason: "control_off" }),
			);
			await h.lane.setExecution(true);
			await h.run();
			expect(h.slateSnapshots.at(-1)?.restore ?? []).not.toContainEqual(
				expect.objectContaining({ outcome: "adopted" }),
			);
			await h.lane.stop("handover");
		});

		it("drops a kept record as revision_changed when the account went Off and On under a reused lane, and never launches it (bug.5306)", async () => {
			const id = required(games[0]).conditionId;
			const revision = { value: 1 as number | undefined };
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
				journal: { revision },
			});
			await h.lane.recoveryReady;
			// Off then On while this lane was kept (suspended or not yet enabled):
			// the control revision moved past the record's.
			revision.value = 3;
			await h.prepare();
			expect(h.launches).toEqual([]);
			expect(h.phase("entry_recovery_dropped")).toEqual([
				expect.objectContaining({
					condition_id: id,
					reason: "revision_changed",
				}),
			]);
			await h.lane.stop("handover");
		});

		it("adopts a restored game by keep's rule long after its first-entry window, so a held game quotes its hedge leg at once", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: record(id),
			});
			await h.lane.recoveryReady;
			h.nowRef.ms += 600_000;
			await h.prepare();
			// No entry batch and no entry window: the session plans from its first
			// tick, and the planner quotes the light leg of a game that holds
			// unmatched shares (it has no recent fill to pause on).
			expect(h.launches).toEqual([
				{ conditionId: id, initialBatch: false, retained: new Map() },
			]);
			await h.lane.stop("handover");
		});

		it("keeps held games deferred slate_full under a lowered maxMarkets, never spends them, and adopts them as slots free", async () => {
			const live = games.slice(0, 3);
			const [a, b, c] = live.map((g) => g.conditionId) as [
				string,
				string,
				string,
			];
			const writes: MakerEntry[] = [];
			const h = slateLane({
				maxMarkets: 1,
				observationSlots: 3,
				live,
				startLive: true,
				restored: [record(a, 0), record(b, 1), record(c, 2)],
				journal: {
					write: (async (entry: MakerEntry) => {
						writes.push(entry);
						return "written" as const;
					}) as WriteMakerEntry,
					controlFresh: { value: true },
				},
			});
			await h.lane.recoveryReady;
			await h.prepare();
			await h.run();
			expect(h.started).toEqual([a]);
			for (const id of [b, c])
				expect(restoreRow(h, id)).toEqual(
					expect.objectContaining({
						outcome: "deferred",
						reason: "slate_full",
					}),
				);
			expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
			h.ended.add(a);
			for (let i = 0; i < 4; i++) await h.run();
			expect(h.started).toEqual([a, b]);
			h.ended.add(b);
			for (let i = 0; i < 4; i++) await h.run();
			expect(h.started).toEqual([a, b, c]);
			expect(
				writes.filter((w) => w.phase === "spent").map((w) => w.conditionId),
			).not.toContain(c);
			await h.lane.stop("handover");
		});

		it("does not restore an entering row", async () => {
			const id = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: { ...record(id), phase: "entering" },
			});
			await h.lane.recoveryReady;
			expect(h.lane.recoveryMarkets().size).toBe(0);
			expect(h.phase("entry_recovery_deferred")).toEqual([]);
			expect(restoreRow(h, id)).toBeUndefined();
			await h.prepare();
			expect(h.started).toEqual([]);
			await h.lane.stop("handover");
		});
	});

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

	it("writes the entering entry on a stale control read; dispatch stays refused (bug.5218)", async () => {
		const controlFresh = { value: true };
		const written: string[] = [];
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 1),
			journal: {
				controlFresh,
				write: async (entry, current) => {
					// Armed rows write at once; the entering row queues behind the
					// shared read connection, as at a kickoff.
					if (entry.phase === "entering") await gate;
					if (!current()) return "stale";
					written.push(entry.phase);
					return "written";
				},
			},
		});
		await h.prepare();
		await h.transition();
		const batch = required(h.batches[0]);
		// The control read ages past 5 s after admission, before the write resolves.
		controlFresh.value = false;
		release();
		await tick();
		expect(written).toContain("entering");
		await expect(batch.committed).resolves.toBe(true);
		expect(batch.allowsDispatch()).toBe(false);
		// Orders already accepted: the active write survives the same stale read.
		await expect(batch.onAccepted?.()).resolves.toBe(true);
		expect(written).toContain("active");
		expect(batch.allowsDispatch()).toBe(false);
		await h.lane.stop();
	});

	it("a lane whose control is Off at its revision journals no spent row for a ready market; an enabled lane still does (bug.5249)", async () => {
		const run = async (off: boolean) => {
			const written: string[] = [];
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				journal: {
					controlFresh: { value: true },
					revision: { value: 3 },
					disabled: (revision) => off && revision === 3,
					write: async (entry, current) => {
						if (!current()) return "stale";
						written.push(entry.phase);
						return "written";
					},
				},
			});
			await h.prepare();
			// Control goes Off before the game starts: the Off lane drops its
			// feeds and the witness (bug.5317), so the start finds nothing to spend.
			// An enabled lane without control spends it `control_unavailable`.
			if (off) await h.lane.setExecution(false);
			else h.scenario.captureNull = true;
			await h.transition();
			await tick();
			await h.lane.stop();
			return {
				written,
				discarded: h.phase("entry_discarded"),
				revoked: h.phase("entry_revoked"),
			};
		};
		const disabledLane = await run(true);
		expect(disabledLane.discarded).toEqual([]);
		expect(disabledLane.revoked).toEqual([
			expect.objectContaining({
				revoke_phase: "unarmed",
				reason: "control_off",
			}),
		]);
		expect(disabledLane.written).not.toContain("spent");
		const enabledLane = await run(false);
		expect(enabledLane.discarded).toHaveLength(1);
		expect(enabledLane.written).toContain("spent");
	});

	it("names why each armed witness is dropped, once per witness (bug.5268)", async () => {
		const reasons = async (mode: "off" | "no_control" | "stop") => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				journal: {
					controlFresh: { value: true },
					revision: { value: 3 },
					write: async (_entry, current) => (current() ? "written" : "stale"),
				},
			});
			await h.prepare();
			if (mode === "off") await h.lane.setExecution(false);
			if (mode === "no_control") h.scenario.captureNull = true;
			if (mode !== "stop") {
				await h.transition();
				await tick();
			}
			await h.lane.stop();
			return h
				.phase("entry_revoked")
				.map((f) => [f.revoke_phase, f.reason, f.condition_id]);
		};
		const off = await reasons("off");
		// bug.5317: an Off lane drops its prepared market at once, unarmed.
		expect(off).toEqual([["unarmed", "control_off", expect.any(String)]]);
		const noControl = await reasons("no_control");
		expect(noControl).toEqual([
			["spent", "control_unavailable", expect.any(String)],
		]);
		// A lane stopped with a ready market drops the witness unarmed, with its reason.
		const stopped = await reasons("stop");
		expect(stopped).toEqual([["unarmed", "lane_stop", expect.any(String)]]);
		// The entry scan says whether execution and control were available.
		const scanned = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await scanned.prepare();
		expect(scanned.phase("entry_scan").at(-1)).toMatchObject({
			execution_enabled: expect.any(Boolean),
			control_allowed: expect.any(Boolean),
		});
		await scanned.lane.stop();
	});

	it.each(["control disabled", "revision changed", "risk unclear"] as const)(
		"still refuses the entering write on %s (bug.5218)",
		async (failure) => {
			const revision = { value: 1 };
			const riskFails = { value: false };
			const written: string[] = [];
			let release: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				risk: {
					nightLossStopUsd: 30,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 100,
					startMs: Date.parse("2026-12-10T12:00:00Z"),
				},
				readRisk: async () => {
					if (riskFails.value) throw new TypeError("ledger down");
					return {
						nightStartMs: guardNightStartMs(SLATE_NOW),
						nightLossUsd: 0,
						totalLossUsd: 0,
						openCostUsd: 0,
						unmarkedShares: 0,
					};
				},
				journal: {
					controlFresh: { value: true },
					revision,
					write: async (entry, current) => {
						if (entry.phase === "entering") await gate;
						if (!current()) return "stale";
						written.push(entry.phase);
						return "written";
					},
				},
			});
			await h.prepare();
			await h.transition();
			const batch = required(h.batches[0]);
			if (failure === "control disabled") await h.lane.setExecution(false);
			else if (failure === "revision changed") revision.value = 2;
			else {
				riskFails.value = true;
				await h.lane.setExecution(true);
			}
			release();
			await tick();
			await expect(batch.committed).resolves.toBe(false);
			expect(written).not.toContain("entering");
			await h.lane.stop();
		},
	);

	it.each(["armed", "active", "entering", "spent", "wrong event"] as const)(
		"rechecks a restored %s game before allowing execution",
		async (phase) => {
			const conditionId = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: {
					conditionId,
					revision: 1,
					phase: phase === "wrong event" ? "active" : phase,
					eventId: phase === "wrong event" ? "other" : `event-${conditionId}`,
					eventSlug: "soccer-team0-other0-2026-12-11",
					sport: "soccer",
					requiresLivePeriod: true,
					startMs: SLATE_NOW + 120000,
					endMs: SLATE_NOW + 7200000,
					tokens: [
						{ tokenId: TOKEN_A, outcome: "A" },
						{ tokenId: TOKEN_B, outcome: "B" },
					],
					armedAtMs: SLATE_NOW - 10000,
					enteredAtMs: phase === "armed" ? null : SLATE_NOW - 1000,
					expiresAtMs: SLATE_NOW + 7200000,
				},
			});
			await h.lane.recoveryReady;
			expect(h.started).toEqual([]);
			// bug.5292: restore is keep's rule. Event ID and slug are labels a running
			// session never checks, so a changed event no longer holds an active game.
			const restores = phase === "active" || phase === "wrong event";
			expect(h.lane.recoveryMarkets().has(conditionId)).toBe(restores);
			await h.prepare();
			// A restored armed game first read live missed its transition: cold refusal.
			expect(h.started).toEqual(restores ? [conditionId] : []);
			expect(h.fences).toHaveLength(0);
			await h.lane.stop("handover");
		},
	);
	// bug.5231: enable lands after the account recovery sweep, which can take
	// longer than the boot wait. Adoption follows fresh facts, not boot age.
	it.each([
		["fresh", true],
		["stale game read", false],
	] as const)(
		"enables a restored active game 30 s after boot with %s facts",
		async (_label, fresh) => {
			const conditionId = required(games[0]).conditionId;
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startLive: true,
				restored: {
					conditionId,
					revision: 1,
					phase: "active",
					eventId: `event-${conditionId}`,
					eventSlug: "soccer-team0-other0-2026-12-11",
					sport: "soccer",
					requiresLivePeriod: true,
					startMs: SLATE_NOW + 120000,
					endMs: SLATE_NOW + 7200000,
					tokens: [
						{ tokenId: TOKEN_A, outcome: "A" },
						{ tokenId: TOKEN_B, outcome: "B" },
					],
					armedAtMs: SLATE_NOW - 10000,
					enteredAtMs: SLATE_NOW - 1000,
					expiresAtMs: SLATE_NOW + 7200000,
				},
			});
			await h.lane.recoveryReady;
			expect(h.lane.recoveryMarkets().has(conditionId)).toBe(true);
			const bootMs = h.nowRef.ms;
			h.nowRef.ms = bootMs + 30_000;
			h.scenario.observationAt = fresh ? h.nowRef.ms : bootMs;
			// The account sweep reads recoveryMarkets() late too: the record stays
			// in the handle (with no retained order) until it is adopted or dropped.
			expect(h.lane.recoveryMarkets().has(conditionId)).toBe(true);
			await h.prepare();
			expect(h.started).toEqual(fresh ? [conditionId] : []);
			// bug.5288: a record that cannot be verified yet is deferred, not spent.
			expect(h.phase("entry_recovery_rejected")).toEqual([]);
			expect(h.phase("entry_recovery_deferred").map((l) => l.reason)).toEqual([
				"restored",
			]);
			expect(
				h.slateSnapshots
					.at(-1)
					?.restore?.find((row) => row.conditionId === conditionId),
			).toEqual(
				expect.objectContaining(
					fresh
						? { outcome: "adopted" }
						: { outcome: "deferred", reason: "game_read_unavailable" },
				),
			);
			await h.lane.stop("handover");
		},
	);
	it("refuses a restored armed game first read live with a missing book, even after books recover", async () => {
		const conditionId = required(games[0]).conditionId;
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 1),
			startLive: true,
			restored: {
				conditionId,
				revision: 1,
				phase: "armed",
				eventId: `event-${conditionId}`,
				eventSlug: "soccer-team0-other0-2026-12-11",
				sport: "soccer",
				requiresLivePeriod: true,
				startMs: SLATE_NOW + 120000,
				endMs: SLATE_NOW + 7200000,
				tokens: [
					{ tokenId: TOKEN_A, outcome: "A" },
					{ tokenId: TOKEN_B, outcome: "B" },
				],
				armedAtMs: SLATE_NOW - 10000,
				enteredAtMs: null,
				expiresAtMs: SLATE_NOW + 7200000,
			},
		});
		h.scenario.book = "disconnected";
		await h.lane.recoveryReady;
		h.scenario.book = "fresh";
		await h.prepare();
		await h.poll();
		expect(h.started).toEqual([]);
		expect(h.fences).toHaveLength(0);
		await h.lane.stop("handover");
	});
	it("refuses a restored armed non-period-gated game first read after start with no period", async () => {
		const conditionId = required(games[0]).conditionId;
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 1),
			startLive: true,
			restored: {
				conditionId,
				revision: 1,
				phase: "armed",
				eventId: `event-${conditionId}`,
				eventSlug: "soccer-team0-other0-2026-12-11",
				sport: "cs2",
				requiresLivePeriod: false,
				startMs: SLATE_NOW - 300000,
				endMs: SLATE_NOW + 7200000,
				tokens: [
					{ tokenId: TOKEN_A, outcome: "A" },
					{ tokenId: TOKEN_B, outcome: "B" },
				],
				armedAtMs: SLATE_NOW - 600000,
				enteredAtMs: null,
				expiresAtMs: SLATE_NOW + 7200000,
			},
		});
		const market = required(h.candidates[0]) as {
			sportTag: string;
			requiresLivePeriod?: boolean;
			state: { period: string | null; startedAt?: string };
		};
		market.sportTag = "cs2";
		market.requiresLivePeriod = false;
		market.state.period = null;
		market.state.startedAt = new Date(SLATE_NOW - 300000).toISOString();
		await h.lane.recoveryReady;
		await h.lane.setExecution(true);
		await h.poll();
		expect(h.started).toEqual([]);
		expect(h.fences).toHaveLength(0);
		await h.lane.stop("handover");
	});
	it("admits a restored armed game only after this process reads it pregame", async () => {
		const conditionId = required(games[0]).conditionId;
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 1),
			restored: {
				conditionId,
				revision: 1,
				phase: "armed",
				eventId: `event-${conditionId}`,
				eventSlug: "soccer-team0-other0-2026-12-11",
				sport: "soccer",
				requiresLivePeriod: true,
				startMs: SLATE_NOW + 120000,
				endMs: SLATE_NOW + 7200000,
				tokens: [
					{ tokenId: TOKEN_A, outcome: "A" },
					{ tokenId: TOKEN_B, outcome: "B" },
				],
				armedAtMs: SLATE_NOW - 10000,
				enteredAtMs: null,
				expiresAtMs: SLATE_NOW + 7200000,
			},
		});
		await h.lane.recoveryReady;
		expect(h.started).toEqual([]);
		await h.begin();
		expect(h.started).toEqual([conditionId]);
		await h.lane.stop("handover");
	});
	function activeRecords() {
		const live = games.slice(0, 3);
		const restored = live.map(
			({ conditionId }, i): MakerEntry => ({
				conditionId,
				revision: 1,
				phase: "active",
				eventId: `event-${conditionId}`,
				eventSlug: `soccer-team${i}-other${i}-2026-12-11`,
				sport: "soccer",
				requiresLivePeriod: true,
				startMs: SLATE_NOW + 120000,
				endMs: SLATE_NOW + 7200000,
				tokens: [
					{ tokenId: TOKEN_A, outcome: "A" },
					{ tokenId: TOKEN_B, outcome: "B" },
				],
				armedAtMs: SLATE_NOW - 10000,
				enteredAtMs: SLATE_NOW - 1000 - i,
				expiresAtMs: SLATE_NOW + 7200000,
			}),
		);
		return { live, restored };
	}
	it("does not extend the first opening while a sibling refresh is pending", async () => {
		const { live, restored } = activeRecords();
		let release = () => {};
		const slow = new Promise<void>((resolve) => {
			release = resolve;
		});
		const h = slateLane({
			maxMarkets: 2,
			live,
			startLive: true,
			restored: restored
				.slice(1)
				.map((e) => ({ ...e, phase: "armed", enteredAtMs: null })),
			refresh: async (id) => {
				if (id === required(live[2]).conditionId) await slow;
			},
		});
		await tick();
		for (let i = 0; i < 4; i++) {
			h.nowRef.ms += 10000;
			await h.poll();
		}
		release();
		await h.prepare();
		expect(h.fences.some((allowed) => allowed())).toBe(false);
		await h.lane.stop("handover");
	});
	it.each([1, 3])(
		"bounds restored active records by %i observation slots (bug.5306)",
		async (observationSlots) => {
			const { live, restored } = activeRecords();
			const h = slateLane({
				maxMarkets: 1,
				observationSlots,
				live,
				startLive: true,
				restored,
			});
			await h.lane.recoveryReady;
			expect([...h.lane.recoveryMarkets().keys()]).toEqual(
				live.slice(0, observationSlots).map((g) => g.conditionId),
			);
			await h.prepare();
			expect(h.started).toEqual([required(live[0]).conditionId]);
			await h.lane.stop("handover");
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
		expect(h.phase("initial_batch_refused")).toEqual([]);
		// The later clock expiry must not replace the first latched reason.
		h.nowRef.ms += 30_000;
		expect(h.fences[0]?.()).toBe(false);
		expect(h.phase("initial_batch_refused")).toEqual([
			expect.objectContaining({
				reason: "metadata_stale",
				observed_at_ms: transition + 2_000,
				window_open: true,
			}),
		]);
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
		// Rank decides the victim only once no armed witness is inside its
		// first-entry window after its start (bug.5287).
		for (let i = 0; i < 16; i += 1) {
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
		// bug.5317: Off drops the witness before the transition, so nothing is spent.
		expect(h.phase("entry_discarded")).toHaveLength(0);
		await h.lane.stop();
	});

	it("Off arriving while a scan is in flight leaves no feed behind (bug.5317)", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.prepare();
		expect(h.feedsCreated()).toBe(1);
		await h.control(false);
		let release = () => {};
		h.scenario.scanGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// A scan begins while On, then the switch goes Off before the universe returns.
		await h.control(true);
		await tick();
		await h.control(false);
		release();
		await tick();
		await tick();
		expect(h.observed()).toEqual([]);
		await h.run();
		await tick();
		expect(h.observed()).toEqual([]);
		await h.lane.stop();
	});

	it("Off arriving while a scan reads market tokens opens no feed (bug.5317)", async () => {
		const h = slateLane({ maxMarkets: 2, live: games.slice(0, 2) });
		let release = () => {};
		h.scenario.tokensGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		await h.control(true);
		await tick();
		await h.control(false);
		release();
		await tick();
		await tick();
		expect(h.feedsCreated()).toBe(0);
		expect(h.observed()).toEqual([]);
		await h.lane.stop();
	});

	it("an Off lane opens no per-market feed and scans on enable (bug.5317)", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await tick();
		await h.run();
		await tick();
		expect(h.feedsCreated()).toBe(0);
		expect(h.observed()).toEqual([]);
		expect(h.phase("entry_scan")).toEqual([]);
		await h.control(true);
		await tick();
		expect(h.feedsCreated()).toBe(1);
		expect(h.observed()).toEqual([ids[0]]);
		await h.control(false);
		expect(h.observed()).toEqual([]);
		await h.run();
		await tick();
		expect(h.feedsCreated()).toBe(1);
		await h.lane.stop();
	});

	describe("entry phase live (task.1791071225)", () => {
		const journalOf = (writes: MakerEntry[]) => ({
			write: (async (entry: MakerEntry) => {
				writes.push(entry);
				return "written" as const;
			}) as WriteMakerEntry,
			controlFresh: { value: true },
		});

		it("enters a game already in play without a pregame witness, writing entering at the admitting read", async () => {
			const writes: MakerEntry[] = [];
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				journal: journalOf(writes),
			});
			await h.prepare();
			expect(h.observed()).toEqual([ids[0]]);
			await h.poll();
			await tick();
			expect(h.started).toEqual([ids[0]]);
			expect(h.phase("entry_live_first_read")).toHaveLength(1);
			const entering = writes.find((w) => w.phase === "entering");
			expect(entering?.armedAtMs).toBe(SLATE_NOW);
			expect(entering?.enteredAtMs).toBe(SLATE_NOW);
			expect(writes.some((w) => w.phase === "armed")).toBe(false);
			await h.lane.stop();
		});

		it("keeps the config_hash of a config without entryPhase; live changes it; other values do not parse", () => {
			const base = { ...DEFAULT_MARKET_MAKER_CONFIG };
			const plain = makerConfigHash(base);
			expect(plain).not.toBeNull();
			expect(makerConfigHash({ ...base, entryPhase: undefined })).toBe(plain);
			const live = makerConfigHash({ ...base, entryPhase: "live" });
			expect(live).not.toBeNull();
			expect(live).not.toBe(plain);
			expect(makerConfigHash({ ...base, entryPhase: "at_start" })).toBeNull();
			expect(makerConfigHash({ ...base, entryPhase: "pre_start" })).toBeNull();
		});

		it("waits on a stale control read and on a missing journal revision without creating feeds", async () => {
			const revision = { value: undefined as number | undefined };
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				journal: { ...journalOf([]), revision },
			});
			await tick();
			await tick();
			await h.control(true);
			await tick();
			const feeds = h.feedsCreated();
			h.nowRef.ms += 10_000;
			await h.poll();
			expect(h.started).toEqual([]);
			expect(h.phase("entry_live_waiting").map((l) => l.reason)).toContain(
				"journal_revision_unavailable",
			);
			revision.value = 1;
			h.scenario.captureNull = true;
			h.nowRef.ms += 10_000;
			await h.poll();
			expect(h.started).toEqual([]);
			expect(h.phase("entry_live_waiting").map((l) => l.reason)).toContain(
				"control_unavailable",
			);
			expect(h.phase("entry_discarded")).toEqual([]);
			expect(h.feedsCreated()).toBe(feeds);
			h.scenario.captureNull = false;
			h.nowRef.ms += 10_000;
			await h.poll();
			await tick();
			expect(h.started).toEqual([ids[0]]);
			await h.lane.stop();
		});

		it("ranks a game in play before a pre-start game and leaves soccer half-time out", async () => {
			const h = slateLane({
				maxMarkets: 2,
				live: games.slice(0, 2),
				entryPhase: "live",
				// index 0 starts in two minutes, index 1 began ten minutes ago.
				startedAgoMs: (i) => (i === 0 ? -120_000 : 10 * 60_000),
				journal: journalOf([]),
			});
			await h.prepare();
			expect(h.observed()).toEqual([ids[1], ids[0]]);
			await h.lane.stop();
			const halfTime = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				livePeriod: "HT",
				journal: journalOf([]),
			});
			await halfTime.prepare();
			expect(halfTime.observed()).toEqual([]);
			await halfTime.lane.stop();
		});

		it("keeps other selector kinds on the start-of-game entry: entryPhase is a no-op there", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				market: { kind: "live_soccer_then_nba" },
				journal: journalOf([]),
			});
			await h.prepare();
			await h.poll();
			expect(h.phase("entry_live_first_read")).toEqual([]);
			expect(h.phase("entry_live_waiting")).toEqual([]);
			await h.lane.stop();
		});

		it("leaves at_start exactly as before: a game in play is not prepared", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				startedAgoMs: 10 * 60_000,
				journal: journalOf([]),
			});
			await h.prepare();
			await h.poll();
			expect(h.observed()).toEqual([]);
			expect(h.started).toEqual([]);
			expect(h.phase("entry_live_first_read")).toEqual([]);
			await h.lane.stop();
		});

		it("does not admit a started game the live ranker rejects (volume floor, elapsed bound)", async () => {
			const lowVolume = slateLane({
				maxMarkets: 1,
				live: [{ ...required(games[0]), volumeUsd: 0 }],
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				journal: journalOf([]),
			});
			await lowVolume.prepare();
			expect(lowVolume.observed()).toEqual([]);
			await lowVolume.lane.stop();
			const tooLate = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 100 * 60_000,
				journal: journalOf([]),
			});
			await tooLate.prepare();
			expect(tooLate.observed()).toEqual([]);
			await tooLate.lane.stop();
		});

		it("enforces selector minVolumeUsd for pre-start games under entryPhase live, and keeps omitted entryPhase pre_start (bug.5343)", async () => {
			// 1. entryPhase: "live" + pre-start volumeUsd < $5k is NOT prepared pre-tip,
			// stays rejected after kickoff while still < $5k, then prepares & admits at >= $5k.
			const thinLive = slateLane({
				maxMarkets: 1,
				live: [{ ...required(games[0]), volumeUsd: 300 }],
				entryPhase: "live",
				startedAgoMs: -120_000,
				journal: journalOf([]),
			});
			await thinLive.prepare();
			expect(thinLive.observed()).toEqual([]);
			expect(thinLive.started).toEqual([]);

			thinLive.nowRef.ms = SLATE_NOW + 180_000;
			const thinCand = required(thinLive.candidates[0]);
			thinCand.state.period = "1H";
			await thinLive.run();
			expect(thinLive.observed()).toEqual([]);
			expect(thinLive.started).toEqual([]);

			thinCand.volumeUsd = 10_000;
			await thinLive.run();
			expect(thinLive.observed()).toEqual([ids[0]]);
			await thinLive.poll();
			await tick();
			expect(thinLive.started).toEqual([ids[0]]);
			await thinLive.lane.stop();

			// 2. entryPhase: "live" + pre-start volumeUsd: null is NOT prepared (UNKNOWN_REFUSES).
			const nullVol = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: -120_000,
				journal: journalOf([]),
			});
			required(nullVol.candidates[0]).volumeUsd = null;
			await nullVol.prepare();
			expect(nullVol.observed()).toEqual([]);
			await nullVol.lane.stop();

			// 3. entryPhase: "live" + pre-start volumeUsd >= $5k still prepares before kickoff.
			const liquidPre = slateLane({
				maxMarkets: 1,
				live: [{ ...required(games[0]), volumeUsd: 10_000 }],
				entryPhase: "live",
				startedAgoMs: -120_000,
				journal: journalOf([]),
			});
			await liquidPre.prepare();
			expect(liquidPre.observed()).toEqual([ids[0]]);
			await liquidPre.lane.stop();

			// 4. Omitted entryPhase (undefined) stays on pre_start (ABSENT_IS_OLD).
			const legacy = slateLane({
				maxMarkets: 1,
				live: [{ ...required(games[0]), volumeUsd: 300 }],
				startedAgoMs: -120_000,
				journal: journalOf([]),
			});
			await legacy.prepare();
			expect(legacy.observed()).toEqual([ids[0]]);
			await legacy.lane.stop();
		});

		it("opens no feed while the switch is Off, then enters a game in play once it is On (bug.5317)", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				journal: journalOf([]),
			});
			// The lane ticks before the switch is On: no feed, no read, nothing spent.
			await tick();
			await tick();
			expect(h.feedsCreated()).toBe(0);
			expect(h.observed()).toEqual([]);
			expect(h.started).toEqual([]);
			expect(h.phase("entry_discarded")).toEqual([]);
			await h.control(true);
			await tick();
			expect(h.observed()).toEqual([ids[0]]);
			h.nowRef.ms += 10_000;
			await h.poll();
			await tick();
			expect(h.started).toEqual([ids[0]]);
			await h.lane.stop();
		});

		it("retries a book that has not landed on the first read, then enters, without a drop", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				journal: journalOf([]),
			});
			h.scenario.book = "disconnected";
			await h.prepare();
			for (let i = 0; i < 3; i++) {
				h.nowRef.ms += 10_000;
				await h.poll();
			}
			expect(h.started).toEqual([]);
			expect(h.observed()).toEqual([ids[0]]);
			expect(h.phase("entry_live_dropped")).toEqual([]);
			h.scenario.book = "fresh";
			h.nowRef.ms += 10_000;
			await h.poll();
			await tick();
			expect(h.started).toEqual([ids[0]]);
			expect(h.phase("entry_live_first_read")).toHaveLength(1);
			await h.lane.stop();
		});

		it("logs entry_live_dropped with the reason when a never-armed candidate leaves", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				journal: journalOf([]),
			});
			h.scenario.book = "crossed";
			await h.prepare();
			h.nowRef.ms += 10_000;
			await h.poll();
			expect(h.started).toEqual([]);
			const dropped = h.phase("entry_live_dropped");
			expect(dropped).toHaveLength(1);
			expect(dropped[0]?.reason).toEqual(expect.any(String));
			expect(dropped[0]?.condition_id).toBe(ids[0]);
			await h.lane.stop();
		});

		// Captured from candidate-a at 02:24:36Z on 2026-12-22 (account c424c617,
		// build 853d7c35): both games ranked first every scan and were dropped
		// silently on the first read, because the book had not landed yet.
		describe.each([
			{
				name: "nfl-ne-kc spreads, Q2",
				conditionId:
					"0x01742c282542b297e9ea22f25c18063737000000000000000000000000000000",
				eventSlug: "nfl-ne-kc-2026-12-22",
				startedAtMs: 1797902100000,
				period: "Q2",
			},
			{
				name: "nhl-utah-van moneyline, P1",
				conditionId:
					"0x013fc47d82a2703d5374b4a3a627307d33000000000000000000000000000000",
				eventSlug: "nhl-utah-van-2026-12-21",
				startedAtMs: 1797904800000,
				period: "P1",
			},
		])("real in-play state: $name", (real) => {
			const observedAtMs = 1797906276925;
			const tokens = [
				{ tokenId: "tok-a", outcome: "Yes" },
				{ tokenId: "tok-b", outcome: "No" },
			] as const;
			const market = {
				conditionId: real.conditionId,
				question: "Q",
				slug: real.eventSlug,
				eventId: "evt",
				eventSlug: real.eventSlug,
				sportTag: real.eventSlug.split("-")[0] ?? "nfl",
				closed: false,
				acceptingOrders: true,
				tokens: [...tokens],
				lifecyclePhase: "live" as const,
				openingLive: true,
				state: {
					id: "g",
					startedAt: new Date(real.startedAtMs).toISOString(),
					live: true,
					ended: false,
					period: real.period,
					elapsed: null,
				},
			};
			const base = {
				conditionId: real.conditionId,
				market,
				observedAtMs,
				previousReadMs: null,
				gameGapLimitMs: 20_000,
				factsFailure: { reason: "book_missing" },
				entryPhase: "live" as const,
			};
			const candidate = {
				eventId: "evt",
				eventSlug: real.eventSlug,
				requiresLivePeriod: false,
				startMs: real.startedAtMs,
				ready: false,
				tokens,
			};
			const graceMs = MARKET_MAKER_DELAYED_START_NULL_PERIOD_GRACE_MS;

			it("retries a first read whose book has not landed instead of dropping", () => {
				expect(
					evaluateCandidateObservation({
						...base,
						candidate: { ...candidate, liveFirstReadMs: observedAtMs },
					}),
				).toEqual({ lifecycle: "delayed_start_grace" });
			});

			it("bounds the retry by the armed window, counted from the first read", () => {
				expect(
					evaluateCandidateObservation({
						...base,
						observedAtMs: observedAtMs + graceMs,
						candidate: { ...candidate, liveFirstReadMs: observedAtMs },
					}),
				).toEqual({ lifecycle: "delayed_start_grace" });
				expect(
					evaluateCandidateObservation({
						...base,
						observedAtMs: observedAtMs + graceMs + 1,
						candidate: { ...candidate, liveFirstReadMs: observedAtMs },
					}),
				).toEqual({ lifecycle: "dropped", reason: "book_missing" });
			});

			it("enters once the book is there", () => {
				expect(
					evaluateCandidateObservation({
						...base,
						factsFailure: null,
						candidate: { ...candidate, liveFirstReadMs: observedAtMs },
					}),
				).toEqual({ lifecycle: "ready_to_enter" });
			});

			it("never retries a non-transient failure, and changes nothing without entryPhase live", () => {
				expect(
					evaluateCandidateObservation({
						...base,
						factsFailure: { reason: "metadata_stale" },
						candidate: { ...candidate, liveFirstReadMs: observedAtMs },
					}),
				).toEqual({ lifecycle: "dropped", reason: "metadata_stale" });
				expect(
					evaluateCandidateObservation({
						...base,
						entryPhase: undefined,
						candidate: { ...candidate, liveFirstReadMs: observedAtMs },
					}),
				).toEqual({ lifecycle: "dropped", reason: "book_missing" });
			});
		});
	});

	it("invalidates an initial dispatch permission across Off and On", async () => {
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 1) });
		await h.begin();
		expect(h.fences).toHaveLength(1);
		expect(h.fences[0]?.()).toBe(true);
		await h.control(false);
		await h.control(true);
		expect(h.fences[0]?.()).toBe(false);
		expect(h.fences[0]?.()).toBe(false);
		expect(h.phase("initial_batch_refused")).toEqual([
			expect.objectContaining({
				reason: "control_inactive",
				execution_enabled: true,
				risk_clear: true,
				control_allowed: false,
				window_open: true,
			}),
		]);
		await h.lane.stop();
	});

	describe("a control read stale inside the grace waits and never spends (bug.5291)", () => {
		const journalOpts = (fresh: { value: boolean }) => ({
			controlFresh: fresh,
			revision: { value: 3 },
			write: async (
				_entry: unknown,
				current: () => boolean,
			): Promise<"written" | "stale"> => (current() ? "written" : "stale"),
		});

		it("makes an entry wait on a stale read, then enter once the read is fresh", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				journal: journalOpts({ value: true }),
			});
			await h.prepare();
			h.scenario.captureNull = true;
			h.scenario.controlStale = true;
			await h.transition();
			expect(h.phase("entry_live_waiting")).toEqual([
				expect.objectContaining({ reason: "control_stale" }),
			]);
			expect(h.phase("entry_revoked")).toEqual([]);
			expect(h.started).toEqual([]);
			h.scenario.captureNull = false;
			h.scenario.controlStale = false;
			h.nowRef.ms += 1_000;
			await h.poll();
			expect(h.started).toEqual([ids[0]]);
			await h.lane.stop();
		});

		it("still spends an entry whose control is missing for another reason", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				journal: journalOpts({ value: true }),
			});
			await h.prepare();
			h.scenario.captureNull = true;
			await h.transition();
			expect(
				h.phase("entry_revoked").map((l) => [l.revoke_phase, l.reason]),
			).toEqual([["spent", "control_unavailable"]]);
			await h.lane.stop();
		});

		it("abandons a waiting entry unarmed once the window ends, and never re-admits it", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				firstEntryWindowMs: 5_000,
				journal: journalOpts({ value: true }),
			});
			await h.prepare();
			h.scenario.captureNull = true;
			h.scenario.controlStale = true;
			await h.transition();
			expect(h.phase("entry_live_waiting")).toHaveLength(1);
			h.nowRef.ms += 6_000;
			await h.poll();
			expect(
				h.phase("entry_revoked").map((l) => [l.revoke_phase, l.reason]),
			).toEqual([["unarmed", "entry_abandoned"]]);
			h.scenario.captureNull = false;
			h.scenario.controlStale = false;
			await h.poll();
			await h.run();
			expect(h.started).toEqual([]);
			await h.lane.stop();
		});

		it("answers wait to a stale first-batch read without latching, and allows once fresh", async () => {
			const fresh = { value: true };
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				firstEntryWindowMs: 5_000,
				journal: journalOpts(fresh),
			});
			await h.begin();
			fresh.value = false;
			h.scenario.controlStale = true;
			expect(h.fences[0]?.()).toBe(false);
			expect(h.batches[0]?.waitsForControl?.()).toBe(true);
			expect(h.phase("initial_batch_refused")).toEqual([]);
			expect(h.phase("initial_batch_waits_control")).toHaveLength(1);
			fresh.value = true;
			h.scenario.controlStale = false;
			expect(h.fences[0]?.()).toBe(true);
			expect(h.batches[0]?.waitsForControl?.()).toBe(false);
			await h.lane.stop();
		});

		it("refuses structurally, not as a wait, when the stale read is not the only refusal", async () => {
			const fresh = { value: true };
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				journal: journalOpts(fresh),
			});
			await h.begin();
			fresh.value = false;
			// Not stale: an Off or a new revision reads as control_inactive.
			h.scenario.controlStale = false;
			expect(h.fences[0]?.()).toBe(false);
			expect(h.batches[0]?.waitsForControl?.()).toBe(false);
			expect(h.phase("initial_batch_refused")).toEqual([
				expect.objectContaining({ reason: "control_inactive" }),
			]);
			await h.lane.stop();
		});

		it("makes a live-entry lane wait on a stale read, then consume the game once the window ends", async () => {
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				entryPhase: "live",
				startedAgoMs: 10 * 60_000,
				firstEntryWindowMs: 5_000,
				journal: { ...journalOpts({ value: true }), revision: { value: 1 } },
			});
			await tick();
			await tick();
			await h.control(true);
			h.scenario.captureNull = true;
			h.scenario.controlStale = true;
			h.nowRef.ms += 1_000;
			await h.poll();
			expect(h.started).toEqual([]);
			expect(h.phase("entry_live_waiting").map((l) => l.reason)).toContain(
				"control_stale",
			);
			h.nowRef.ms += 6_000;
			await h.poll();
			h.scenario.captureNull = false;
			h.scenario.controlStale = false;
			h.nowRef.ms += 1_000;
			await h.poll();
			await h.run();
			expect(h.started).toEqual([]);
			expect(h.phase("entry_revoked").map((l) => l.revoke_phase)).not.toContain(
				"spent",
			);
			await h.lane.stop();
		});

		it("abandons a waited-out first batch even when the stopped session's cleanup rejects", async () => {
			const fresh = { value: true };
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				firstEntryWindowMs: 5_000,
				stopRejects: new Set([ids[0] as string]),
				journal: journalOpts(fresh),
			});
			await h.begin();
			fresh.value = false;
			h.scenario.controlStale = true;
			h.nowRef.ms += 6_000;
			expect(h.fences[0]?.()).toBe(false);
			h.scenario.jobStopped = true;
			await h.run();
			expect(
				h.phase("entry_revoked").map((l) => [l.revoke_phase, l.reason]),
			).toEqual([["unarmed", "entry_abandoned"]]);
			await h.lane.stop().catch(() => {});
		});

		it("abandons a stopped first batch that waited out the window, but spends one that did not wait", async () => {
			const outcome = async (stale: boolean, pending: boolean) => {
				const fresh = { value: true };
				const h = slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					firstEntryWindowMs: 5_000,
					journal: journalOpts(fresh),
				});
				await h.begin();
				fresh.value = false;
				h.scenario.controlStale = stale;
				h.nowRef.ms += 6_000;
				expect(h.fences[0]?.()).toBe(false);
				h.scenario.jobStopped = true;
				h.scenario.firstBatchPending = pending;
				await h.run();
				const revoked = h
					.phase("entry_revoked")
					.map((l) => [l.revoke_phase, l.reason]);
				await h.lane.stop();
				return revoked;
			};
			expect(await outcome(true, true)).toEqual([
				["unarmed", "entry_abandoned"],
			]);
			// Orders may have been placed: the entry happened, as today.
			expect(await outcome(true, false)).toEqual([
				["spent", "session_stopped"],
			]);
			// The window ended without a stale read: a structural stop, as today.
			expect(await outcome(false, true)).toEqual([
				["spent", "session_stopped"],
			]);
		});

		it("emits stop_reason on session_stopped entry_revoked (and unknown when absent, null, or empty) (bug.5294)", async () => {
			const runWith = async (
				stopReason?: string | null,
				omitStopReason = false,
			) => {
				const fresh = { value: true };
				const h = slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					firstEntryWindowMs: 5_000,
					journal: journalOpts(fresh),
					...(omitStopReason ? { omitStopReason } : {}),
				});
				await h.begin();
				h.scenario.jobStopped = true;
				h.scenario.firstBatchPending = false;
				h.scenario.stopReason = stopReason;
				await h.run();
				const revoked = h
					.phase("entry_revoked")
					.map((l) => [l.revoke_phase, l.reason, l.stop_reason]);
				await h.lane.stop();
				return revoked;
			};
			expect(await runWith("paper_feed_gap_unknown")).toEqual([
				["spent", "session_stopped", "paper_feed_gap_unknown"],
			]);
			expect(await runWith(undefined, true)).toEqual([
				["spent", "session_stopped", "unknown"],
			]);
			expect(await runWith(null)).toEqual([
				["spent", "session_stopped", "unknown"],
			]);
			expect(await runWith("")).toEqual([
				["spent", "session_stopped", "unknown"],
			]);
		});

		it("abandons a waited-out first batch when suspend runs while the stopped session's cleanup is still pending", async () => {
			const fresh = { value: true };
			let release = () => {};
			const h = slateLane({
				maxMarkets: 1,
				live: games.slice(0, 1),
				firstEntryWindowMs: 5_000,
				journal: journalOpts(fresh),
				onStop: () =>
					new Promise<void>((resolve) => {
						release = resolve;
					}),
			});
			await h.begin();
			fresh.value = false;
			h.scenario.controlStale = true;
			h.nowRef.ms += 6_000;
			expect(h.fences[0]?.()).toBe(false);
			h.scenario.jobStopped = true;
			const running = h.run();
			await tick();
			const suspending = h.lane.suspend();
			await tick();
			release();
			await Promise.all([running, suspending]);
			expect(
				h.phase("entry_revoked").map((l) => [l.revoke_phase, l.reason]),
			).toEqual([["unarmed", "entry_abandoned"]]);
		});

		it("abandons a pending first batch at suspend and leaves a placed one entering", async () => {
			const suspended = async (pending: boolean) => {
				const fresh = { value: true };
				const h = slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					journal: journalOpts(fresh),
				});
				await h.begin();
				h.scenario.firstBatchPending = pending;
				await h.lane.suspend();
				return h.phase("entry_revoked").map((l) => [l.revoke_phase, l.reason]);
			};
			expect(await suspended(true)).toEqual([["unarmed", "entry_abandoned"]]);
			expect(await suspended(false)).toEqual([]);
		});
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

	describe("idle session past its entry lifetime (bug.5323)", () => {
		// Gamma and the CLOB leave a finished hockey game open (no ended, no period,
		// accepting orders, one-sided book) until UMA resolves it: no over signal.
		const IDLE: MarketMakerSessionHoldings = Object.freeze({
			state: "blocked",
			ownedOrders: 0,
			placingOrders: 0,
			unsettledOrders: 0,
			recentFills: 0,
			lastDecision: { quoting: false, reason: "missing_facts" },
			inventory: { shares: 0, openOrders: 0, unreconciledFills: 0 },
		});
		const first = ids[0] as string;
		// The fixture's game ends two hours in; its entry lasts four hours past that.
		const PAST_LIFETIME_MS = 7 * 60 * 60_000;
		async function held(holder: MarketMakerSessionHoldings | null) {
			const h = slateLane({
				maxMarkets: 2,
				observationSlots: 4,
				live: games.slice(0, 1),
				journal: {
					controlFresh: { value: true },
					write: async (_entry, current) => (current() ? "written" : "stale"),
				},
				...(holder ? { holdings: () => holder } : {}),
			});
			await h.prepare();
			await h.transitionOnly([first]);
			expect(h.started).toEqual([first]);
			return h;
		}

		it("keeps an idle session inside the lookback", async () => {
			const h = await held(IDLE);
			await h.run();
			await h.run();
			await h.run();
			expect(h.stopped).toEqual([]);
			await h.lane.stop();
		});

		it("finishes an idle session once its entry lifetime has passed, after two ticks", async () => {
			const h = await held(IDLE);
			h.nowRef.ms += PAST_LIFETIME_MS;
			await h.run();
			expect(h.stopped).toEqual([]);
			await h.run();
			expect(h.stopped).toEqual([first]);
			expect(h.phase("market_finished")).toEqual([
				expect.objectContaining({ condition_id: first, active_markets: 0 }),
			]);
			await h.lane.stop();
		});

		it.each([
			["a resting order", { ownedOrders: 1 }],
			["a placement in flight", { placingOrders: 1 }],
			["an own fill not yet read", { recentFills: 1 }],
			[
				"shares",
				{ inventory: { shares: 5, openOrders: 0, unreconciledFills: 0 } },
			],
			["a failed exposure read", { inventory: null }],
			[
				"a quoting latest decision",
				{ lastDecision: { quoting: true, reason: "quoted" } },
			],
		] as const)(
			"keeps a session past its lifetime that has %s",
			async (_case, patch: Partial<MarketMakerSessionHoldings>) => {
				const h = await held({ ...IDLE, ...patch });
				h.nowRef.ms += PAST_LIFETIME_MS;
				await h.run();
				await h.run();
				await h.run();
				expect(h.stopped).toEqual([]);
				await h.lane.stop();
			},
		);

		it("keeps a session whose ownership is unknown", async () => {
			const h = await held(null);
			h.nowRef.ms += PAST_LIFETIME_MS;
			await h.run();
			await h.run();
			await h.run();
			expect(h.stopped).toEqual([]);
			await h.lane.stop();
		});
	});

	describe("slot yield (bug.5202, market-maker-entry-policy)", () => {
		const IDLE: MarketMakerSessionHoldings = Object.freeze({
			state: "ready",
			ownedOrders: 0,
			placingOrders: 0,
			unsettledOrders: 0,
			recentFills: 0,
			lastDecision: { quoting: false, reason: "extreme_odds" },
			inventory: { shares: 0, openOrders: 0, unreconciledFills: 0 },
		});
		const [first, second] = [ids[0] as string, ids[1] as string];
		/** One slot held by `first`; `second` goes live while it holds. */
		async function fullSlate(
			holder: MarketMakerSessionHoldings | null,
			opts: { firstEntryWindowMs?: number } = {},
		) {
			const h = slateLane({
				maxMarkets: 1,
				observationSlots: 2,
				live: games.slice(0, 2),
				...(holder ? { holdings: () => holder } : {}),
				...opts,
			});
			await h.prepare();
			await h.transitionOnly([first]);
			expect(h.started).toEqual([first]);
			return h;
		}

		it("an idle refusing holder yields: the newcomer enters inside its window and the holder stops", async () => {
			const h = await fullSlate(IDLE);
			await h.transitionOnly([second]);
			expect(h.started).toEqual([first, second]);
			expect(h.stopped).toEqual([first]);
			expect(h.phase("entry_discarded")).toEqual([]);
			expect(h.phase("market_released")).toEqual([
				expect.objectContaining({
					reason: "slot_yield",
					condition_id: first,
					rank: null,
					last_decision_reason: "extreme_odds",
					for_condition_id: second,
				}),
			]);
			// The yielded market is spent: it never re-enters this lane.
			required(h.candidates[0]).state.period = "NS";
			await h.run();
			await h.transitionOnly([first]);
			expect(h.started).toEqual([first, second]);
			await h.lane.stop();
		});

		it.each([
			["a resting or failed-cancel order", { ownedOrders: 1 }],
			["a placement in flight", { placingOrders: 1 }],
			[
				"a matched order dropped on cancel_pending_fill_accounting",
				{ unsettledOrders: 1 },
			],
			["an own fill not yet in the exposure read", { recentFills: 1 }],
			[
				"shares",
				{ inventory: { shares: 5, openOrders: 0, unreconciledFills: 0 } },
			],
			[
				"an open ledger row",
				{ inventory: { shares: 0, openOrders: 1, unreconciledFills: 0 } },
			],
			[
				"an unreconciled fill",
				{ inventory: { shares: 0, openOrders: 0, unreconciledFills: 1 } },
			],
			["a failed or stale exposure read", { inventory: null }],
			["no decision yet", { lastDecision: null }],
			[
				"a quoting latest decision",
				{ lastDecision: { quoting: true, reason: "quoted" } },
			],
			["a cancel in flight", { state: "cancel_pending" as const }],
			["a session still synchronizing", { state: "synchronizing" as const }],
		] as const)(
			"never yields a holder with %s",
			async (_case, patch: Partial<MarketMakerSessionHoldings>) => {
				const h = await fullSlate({ ...IDLE, ...patch });
				await h.transitionOnly([second]);
				expect(h.started).toEqual([first]);
				expect(h.stopped).toEqual([]);
				expect(h.phase("entry_discarded")).toEqual([
					expect.objectContaining({
						condition_id: second,
						reason: "slate_full",
						window_open: true,
						holders: [
							{
								condition_id: first,
								idle: false,
								rank: null,
								last_decision_reason:
									patch.lastDecision === undefined
										? "extreme_odds"
										: (patch.lastDecision?.reason ?? null),
							},
						],
					}),
				]);
				await h.lane.stop();
			},
		);

		it("never yields a session with no ownership read (unknown is owning)", async () => {
			const h = await fullSlate(null);
			await h.transitionOnly([second]);
			expect(h.started).toEqual([first]);
			expect(h.stopped).toEqual([]);
			expect(h.phase("entry_discarded")).toEqual([
				expect.objectContaining({
					reason: "slate_full",
					holders: [expect.objectContaining({ idle: false })],
				}),
			]);
			await h.lane.stop();
		});

		it("never yields after the newcomer's first-entry deadline", async () => {
			const h = await fullSlate(IDLE, { firstEntryWindowMs: 0 });
			await h.transitionOnly([second]);
			expect(h.started).toEqual([first]);
			expect(h.stopped).toEqual([]);
			expect(h.phase("entry_discarded")).toEqual([
				expect.objectContaining({
					reason: "slate_full",
					window_open: false,
					holders: [expect.objectContaining({ idle: true })],
				}),
			]);
			await h.lane.stop();
		});

		it("never yields when the newcomer has another refusal reason", async () => {
			const h = await fullSlate(IDLE);
			h.scenario.captureNull = true;
			await h.transitionOnly([second]);
			expect(h.started).toEqual([first]);
			expect(h.stopped).toEqual([]);
			expect(h.phase("market_released")).toEqual([]);
			expect(h.phase("entry_discarded")).toHaveLength(1);
			await h.lane.stop();
		});

		it("idle means owns nothing and refuses; unknown is never idle", () => {
			expect(isMarketMakerSessionIdle(IDLE)).toBe(true);
			expect(isMarketMakerSessionIdle({ ...IDLE, state: "blocked" })).toBe(
				true,
			);
			expect(isMarketMakerSessionIdle(undefined)).toBe(false);
			expect(isMarketMakerSessionIdle(null)).toBe(false);
			expect(isMarketMakerSessionIdle({ ...IDLE, state: "resting" })).toBe(
				false,
			);
		});

		it("yields the worst rank first: unranked before ranked, ties by condition id", () => {
			const holder = (
				conditionId: string,
				rank: number | null,
				idle = true,
			) => ({
				conditionId,
				rank,
				idle,
				lastDecisionReason: "extreme_odds",
			});
			expect(
				chooseMarketMakerSlotYield([
					holder("0xa", 9),
					holder("0xc", null),
					holder("0xb", null),
					holder("0xd", 3),
				]),
			).toBe("0xb");
			expect(
				chooseMarketMakerSlotYield([
					holder("0xa", 2),
					holder("0xc", 7),
					holder("0xb", 7),
					holder("0xd", null, false),
				]),
			).toBe("0xb");
			expect(
				chooseMarketMakerSlotYield([holder("0xa", null, false)]),
			).toBeNull();
			expect(chooseMarketMakerSlotYield([])).toBeNull();
		});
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
		const LIMITS: AssignmentGuardLimits = {
			nightLossStopUsd: 30,
			lossBudgetUsd: 100,
			maxOpenCostUsd: 100,
			startMs: Date.parse("2026-12-10T12:00:00Z"),
		};
		const NIGHT = guardNightStartMs(SLATE_NOW);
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
				readRisk: async (): Promise<AssignmentRiskReading> => {
					calls.value += 1;
					if (fails.value) throw new TypeError("ledger down");
					return { ...reading };
				},
			};
		}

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

		it("admits nothing on a failed reading, keeps running sessions, and halts on the tenth in a row (bug.5263)", async () => {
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
			for (let i = 0; i < 9; i++) await h.run();
			expect(h.stopped).toEqual([]);
			expect(h.phase("risk_stop")).toEqual([]);
			expect(
				h.phase("risk_read_failed").map((l) => l.consecutive_failures),
			).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
			await h.run();
			expect(h.stopped).toEqual(ids.slice(0, 3));
			expect(h.phase("risk_stop")).toEqual([
				expect.objectContaining({
					reason: "risk_unreadable",
					consecutive_failures: 10,
				}),
			]);
			r.fails.value = false;
			await h.run();
			expect(h.started).toHaveLength(3);
			await h.lane.stop();
		});

		it("a good reading between failures resets the count: nine, one good, nine more never halt (bug.5263)", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 2),
				risk: LIMITS,
				readRisk: r.readRisk,
			});
			await h.begin();
			r.fails.value = true;
			for (let i = 0; i < 9; i++) await h.run();
			r.fails.value = false;
			await h.run();
			r.fails.value = true;
			for (let i = 0; i < 9; i++) await h.run();
			expect(h.stopped).toEqual([]);
			expect(h.phase("risk_stop")).toEqual([]);
			await h.lane.stop();
		});

		// bug.5260: one failed risk read at boot must not spend every active record.
		describe("boot recovery with an unreadable risk (bug.5260)", () => {
			const activeRecord = () => {
				const conditionId = required(games[0]).conditionId;
				return {
					conditionId,
					revision: 1,
					phase: "active" as const,
					eventId: `event-${conditionId}`,
					eventSlug: "soccer-team0-other0-2026-12-11",
					sport: "soccer",
					requiresLivePeriod: true,
					startMs: SLATE_NOW + 120000,
					endMs: SLATE_NOW + 7200000,
					tokens: [
						{ tokenId: TOKEN_A, outcome: "A" },
						{ tokenId: TOKEN_B, outcome: "B" },
					],
					armedAtMs: SLATE_NOW - 10000,
					enteredAtMs: SLATE_NOW - 1000,
					expiresAtMs: SLATE_NOW + 7200000,
				};
			};
			const bootLane = (r: ReturnType<typeof riskState>) =>
				slateLane({
					maxMarkets: 1,
					live: games.slice(0, 1),
					startLive: true,
					risk: LIMITS,
					readRisk: r.readRisk,
					restored: activeRecord(),
				});

			it("defers the record, never spends it, and launches it once risk reads (no second entry)", async () => {
				const r = riskState();
				r.fails.value = true;
				const h = bootLane(r);
				const id = required(games[0]).conditionId;
				await h.lane.recoveryReady;
				expect(h.phase("entry_recovery_rejected")).toEqual([]);
				expect(h.phase("entry_recovery_deferred")).toEqual([
					expect.objectContaining({
						condition_id: id,
						reason: "restored",
					}),
				]);
				expect(h.phase("entry_recovery")).toEqual([
					expect.objectContaining({
						active_records: 1,
						deferred: [id],
					}),
				]);
				// Enable while risk still fails: nothing starts, the live scan does not re-enter it.
				await h.prepare();
				expect(h.started).toEqual([]);
				expect(h.phase("entry_recovery_dropped")).toEqual([]);
				r.fails.value = false;
				await h.run();
				expect(h.started).toEqual([id]);
				expect(h.phase("entry_recovery_adopted_late")).toHaveLength(1);
				await h.run();
				expect(h.started).toEqual([id]);
				await h.lane.stop("handover");
			});

			it("drops a deferred record when its witness expires, with a logged reason", async () => {
				const r = riskState();
				r.fails.value = true;
				const h = bootLane(r);
				await h.lane.recoveryReady;
				await h.prepare();
				expect(h.phase("entry_recovery_dropped")).toEqual([]);
				h.nowRef.ms = SLATE_NOW + 7_300_000;
				r.fails.value = false;
				await h.run();
				expect(h.phase("entry_recovery_dropped")).toEqual([
					expect.objectContaining({ reason: "witness_expired" }),
				]);
				expect(h.started).toEqual([]);
				await h.lane.stop("handover");
			});

			it("drops a deferred record when a limit halts", async () => {
				const r = riskState();
				r.fails.value = true;
				const h = bootLane(r);
				await h.lane.recoveryReady;
				await h.prepare();
				expect(h.phase("entry_recovery_dropped")).toEqual([]);
				r.fails.value = false;
				r.reading.nightLossUsd = 30;
				await h.run();
				expect(h.phase("entry_recovery_dropped")).toEqual([
					expect.objectContaining({ reason: "night_loss_stop" }),
				]);
				expect(h.started).toEqual([]);
				await h.lane.stop("handover");
			});

			it("clears deferred records on stop without spending the persisted record", async () => {
				const r = riskState();
				r.fails.value = true;
				const h = bootLane(r);
				await h.lane.recoveryReady;
				await h.lane.stop("handover");
				expect(h.phase("entry_recovery_dropped")).toEqual([
					expect.objectContaining({ reason: "lane_stopped" }),
				]);
				expect(h.started).toEqual([]);
			});

			it("clears deferred records when control turns off", async () => {
				const r = riskState();
				r.fails.value = true;
				const h = bootLane(r);
				await h.lane.recoveryReady;
				await h.lane.setExecution(false);
				expect(h.phase("entry_recovery_dropped")).toEqual([
					expect.objectContaining({ reason: "control_off" }),
				]);
				r.fails.value = false;
				await h.lane.setExecution(true);
				await h.run();
				expect(h.started).toEqual([]);
				await h.lane.stop("handover");
			});

			// bug.5306 (algorithm-account-lifecycle, Config while On): every restored
			// active record takes one path, whatever its planner digest.
			describe("one restore path for an active record (bug.5299, bug.5306)", () => {
				const inheritLane = (plannerDigest: string) => {
					const writes: MakerEntry[] = [];
					const h = slateLane({
						maxMarkets: 1,
						live: games.slice(0, 1),
						startLive: true,
						risk: LIMITS,
						readRisk: riskState().readRisk,
						restored: { ...activeRecord(), plannerDigest },
						journal: {
							write: (async (entry: MakerEntry) => {
								writes.push(entry);
								return "written" as const;
							}) as WriteMakerEntry,
							controlFresh: { value: true },
						},
					});
					return { h, writes };
				};

				it.each([
					["an older planner digest", "older-planner"],
					["the current planner digest", "planner"],
				])(
					"a restart with %s defers the record, launches it with an empty retained map and re-stamps it active",
					async (_label, digest) => {
						const { h, writes } = inheritLane(digest);
						const id = required(games[0]).conditionId;
						await h.lane.recoveryReady;
						// The handle names the market with no retained order: the sweep
						// cancels every order it can identify.
						expect(h.lane.recoveryMarkets()).toEqual(
							new Map([[id, new Map()]]),
						);
						expect(h.phase("entry_recovery_deferred")).toEqual([
							expect.objectContaining({ condition_id: id, reason: "restored" }),
						]);
						expect(h.phase("entry_recovery")).toEqual([
							expect.objectContaining({ active_records: 1, deferred: [id] }),
						]);
						await h.lane.setExecution(true);
						await h.run();
						expect(h.started).toEqual([id]);
						expect(h.phase("entry_recovery_adopted_late")).toHaveLength(1);
						expect(h.phase("entry_restored")).toEqual([
							expect.objectContaining({
								condition_id: id,
								retained_order_ids: [],
							}),
						]);
						expect(h.lane.recoveryMarkets().size).toBe(0);
						const active = writes.filter((w) => w.phase === "active");
						expect(active).toEqual([
							expect.objectContaining({
								conditionId: id,
								armedAtMs: SLATE_NOW - 10000,
								enteredAtMs: SLATE_NOW - 1000,
							}),
						]);
						expect(active[0]).not.toHaveProperty("plannerDigest");
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						await h.run();
						expect(h.started).toEqual([id]);
						await h.lane.stop("handover");
					},
				);

				it("bounds inherited records by the observation slots", async () => {
					const second = required(games[1]).conditionId;
					const h = slateLane({
						maxMarkets: 1,
						observationSlots: 1,
						live: games.slice(0, 2),
						startLive: true,
						risk: LIMITS,
						readRisk: riskState().readRisk,
						restored: [
							{ ...activeRecord(), plannerDigest: "older-planner" },
							{
								...activeRecord(),
								conditionId: second,
								eventId: `event-${second}`,
								plannerDigest: "older-planner",
							},
						],
					});
					await h.lane.recoveryReady;
					expect(h.phase("entry_recovery_deferred")).toEqual([
						expect.objectContaining({
							condition_id: required(games[0]).conditionId,
							reason: "restored",
						}),
					]);
					expect(h.phase("entry_recovery")).toEqual([
						expect.objectContaining({ active_records: 2 }),
					]);
					expect(h.phase("entry_recovery_dropped")).toEqual([
						expect.objectContaining({
							condition_id: second,
							reason: "observation_slots",
						}),
					]);
					await h.lane.stop("handover");
				});

				it("logs the boot line when no record is offered", async () => {
					const h = slateLane({
						maxMarkets: 1,
						live: games.slice(0, 1),
						journal: {
							write: (async () => "written" as const) as WriteMakerEntry,
							controlFresh: { value: true },
						},
					});
					expect(h.phase("entry_recovery")).toEqual([
						expect.objectContaining({
							active_records: 0,
							loaded: 0,
						}),
					]);
					await h.lane.stop("handover");
				});
			});

			// bug.5280: the boot read passed, the read taken at enable failed.
			describe("a failed enable (bug.5280)", () => {
				const bootWithJournal = (r: ReturnType<typeof riskState>) => {
					const writes: MakerEntry[] = [];
					const h = slateLane({
						maxMarkets: 1,
						live: games.slice(0, 1),
						startLive: true,
						risk: LIMITS,
						readRisk: r.readRisk,
						restored: activeRecord(),
						journal: {
							write: (async (entry: MakerEntry) => {
								writes.push(entry);
								return "written" as const;
							}) as WriteMakerEntry,
							controlFresh: { value: true },
						},
					});
					return { h, writes };
				};

				// bug.5288: a restart with a game in play whose schedule moved or whose
				// feed is cold must not spend it.
				it("restores an active record whose game is not live yet but shows no over signal: entry's live test is not a restore test (bug.5292)", async () => {
					const r = riskState();
					const writes: MakerEntry[] = [];
					const h = slateLane({
						maxMarkets: 1,
						live: games.slice(0, 1),
						startLive: false,
						risk: LIMITS,
						readRisk: r.readRisk,
						restored: activeRecord(),
						journal: {
							write: (async (entry: MakerEntry) => {
								writes.push(entry);
								return "written" as const;
							}) as WriteMakerEntry,
							controlFresh: { value: true },
						},
					});
					const id = required(games[0]).conditionId;
					await h.lane.recoveryReady;
					// The sweep asks while the game reads not live (start moved): keep's
					// rule has no live test, so the record restores; the planner refuses
					// pre_game until the start.
					expect(h.lane.recoveryMarkets().has(id)).toBe(true);
					expect(h.phase("entry_recovery_rejected")).toEqual([]);
					await h.lane.setExecution(true);
					await h.run();
					expect(h.started).toEqual([id]);
					expect(h.slateSnapshots.at(-1)?.restore).toEqual([
						expect.objectContaining({ conditionId: id, outcome: "adopted" }),
					]);
					expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
					await h.lane.stop("handover");
				});

				it("drops a restored active record that can never trade again at its first tick, with a logged reason (bug.5288)", async () => {
					const r = riskState();
					const { h, writes } = bootWithJournal(r);
					const id = required(games[0]).conditionId;
					await h.lane.recoveryReady;
					h.nowRef.ms = SLATE_NOW + 7_300_000;
					// Nothing is judged in the handle: the record stays named there.
					expect(h.lane.recoveryMarkets().has(id)).toBe(true);
					expect(h.phase("entry_recovery_rejected")).toEqual([]);
					await h.lane.setExecution(true);
					await h.run();
					expect(h.phase("entry_recovery_dropped")).toEqual([
						expect.objectContaining({ reason: "witness_expired" }),
					]);
					expect(writes.some((w) => w.phase === "spent")).toBe(true);
					expect(h.slateSnapshots.at(-1)?.restore).toEqual([
						expect.objectContaining({
							conditionId: id,
							outcome: "dropped",
							reason: "witness_expired",
						}),
					]);
					expect(h.started).toEqual([]);
					await h.lane.stop("handover");
				});

				it("keeps the record deferred when the enable read fails, and adopts it once risk reads", async () => {
					const r = riskState();
					const { h, writes } = bootWithJournal(r);
					const id = required(games[0]).conditionId;
					await h.lane.recoveryReady;
					expect(h.phase("entry_recovery")).toEqual([
						expect.objectContaining({ deferred: [id] }),
					]);
					r.fails.value = true;
					await h.lane.setExecution(true);
					await h.run();
					// The failed read spent nothing and kept the record deferred.
					expect(h.started).toEqual([]);
					expect(h.phase("entry_revoked")).toEqual([]);
					expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
					expect(h.lane.recoveryMarkets().has(id)).toBe(true);
					r.fails.value = false;
					await h.run();
					expect(h.started).toEqual([id]);
					expect(h.phase("entry_recovery_adopted_late")).toHaveLength(1);
					expect(h.phase("entry_revoked")).toEqual([]);
					expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
					await h.lane.stop("handover");
				});

				it("keeps the restored record when no execution can be captured, and a later tick launches it", async () => {
					const r = riskState();
					const { h, writes } = bootWithJournal(r);
					const id = required(games[0]).conditionId;
					await h.lane.recoveryReady;
					h.scenario.captureNull = true;
					await h.lane.setExecution(true);
					await h.run();
					expect(h.started).toEqual([]);
					expect(h.phase("entry_revoked")).toEqual([]);
					expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
					h.scenario.captureNull = false;
					await h.run();
					expect(h.started).toEqual([id]);
					expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
					await h.lane.stop("handover");
				});

				// bug.5268: a stale control read stops the lane; it is not an Off.
				describe("suspended by a stale control read (bug.5268)", () => {
					const enabled = async (r: ReturnType<typeof riskState>) => {
						const made = bootWithJournal(r);
						await made.h.lane.recoveryReady;
						await made.h.lane.setExecution(true);
						await made.h.run();
						return made;
					};

					it("stops the session without spending the active game, and the next enable restores it", async () => {
						const r = riskState();
						const { h, writes } = await enabled(r);
						const id = required(games[0]).conditionId;
						expect(h.started).toEqual([id]);
						await h.lane.suspend();
						expect(h.phase("lane_suspended")).toEqual([
							expect.objectContaining({ kept: [id], running: 1 }),
						]);
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						expect(h.phase("entry_revoked")).toEqual([]);
						await h.lane.setExecution(true);
						await h.run();
						expect(h.started).toEqual([id, id]);
						expect(h.phase("entry_restored")).toHaveLength(2);
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						expect(h.phase("entry_revoked")).toEqual([]);
						await h.lane.stop("handover");
					});

					it("waits for a tick already running, past the boot deadline, so the restored records survive it (bug.5268)", async () => {
						const r = riskState();
						const id = required(games[0]).conditionId;
						const writes: MakerEntry[] = [];
						const gate: { open: () => void; on: boolean } = {
							open: () => {},
							on: false,
						};
						const h = slateLane({
							maxMarkets: 1,
							live: games.slice(0, 1),
							startLive: true,
							risk: LIMITS,
							readRisk: async () => {
								if (gate.on)
									await new Promise<void>((resolve) => {
										gate.open = resolve;
									});
								return r.readRisk();
							},
							restored: activeRecord(),
							journal: {
								write: (async (entry: MakerEntry) => {
									writes.push(entry);
									return "written" as const;
								}) as WriteMakerEntry,
								controlFresh: { value: true },
							},
						});
						await h.lane.recoveryReady;
						await h.lane.setExecution(true);
						await h.run();
						// Long after the boot restore bound, a tick is waiting on its risk read.
						h.nowRef.ms += 60_000;
						gate.on = true;
						const ticking = h.run();
						await tick();
						let suspended = false;
						const suspending = h.lane.suspend().then(() => {
							suspended = true;
						});
						await tick();
						await tick();
						expect(suspended).toBe(false);
						gate.on = false;
						gate.open();
						await ticking;
						await suspending;
						expect(suspended).toBe(true);
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						expect(h.phase("entry_revoked")).toEqual([]);
						await h.lane.setExecution(true);
						await h.run();
						expect(h.started).toEqual([id, id]);
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						await h.lane.stop("handover");
					});

					it("the account sweep does not decline a kept record while the suspension's restore is still reading (bug.5268)", async () => {
						const r = riskState();
						const { h, writes } = await enabled(r);
						const id = required(games[0]).conditionId;
						await h.lane.suspend();
						// The sweep asks before the restore has read risk or the game.
						expect(h.lane.recoveryMarkets().has(id)).toBe(true);
						expect(h.phase("entry_recovery_rejected")).toEqual([]);
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						await h.lane.recoveryReady;
						await h.lane.setExecution(true);
						await h.run();
						expect(h.started).toEqual([id, id]);
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						await h.lane.stop("handover");
					});

					it("keeps the records when a cancel fails during the suspension (bug.5268)", async () => {
						const r = riskState();
						const id = required(games[0]).conditionId;
						const writes: MakerEntry[] = [];
						const h = slateLane({
							maxMarkets: 1,
							live: games.slice(0, 1),
							startLive: true,
							risk: LIMITS,
							readRisk: r.readRisk,
							restored: activeRecord(),
							stopRejects: new Set([id]),
							journal: {
								write: (async (entry: MakerEntry) => {
									writes.push(entry);
									return "written" as const;
								}) as WriteMakerEntry,
								controlFresh: { value: true },
							},
						});
						await h.lane.recoveryReady;
						await h.lane.setExecution(true);
						await h.run();
						expect(h.started).toEqual([id]);
						await expect(h.lane.suspend()).rejects.toBeDefined();
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						// The failed cancel did not lose the record: the next enable restores it.
						await h.lane.setExecution(true);
						await h.run();
						expect(h.started).toEqual([id, id]);
						expect(h.phase("entry_restored")).toHaveLength(2);
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
					});

					it("the lane's own Off call after a suspension spends the kept record (the control runtime reaches it only at the next enable)", async () => {
						const r = riskState();
						const { h } = await enabled(r);
						await h.lane.suspend();
						await h.lane.setExecution(false);
						expect(h.phase("entry_recovery_dropped")).toEqual([
							expect.objectContaining({ reason: "control_off" }),
						]);
						await h.lane.stop("handover");
					});

					it("keeps the record when no execution can be captured, and drops it once its witness expired", async () => {
						const r = riskState();
						const { h, writes } = await enabled(r);
						await h.lane.suspend();
						h.scenario.captureNull = true;
						await h.lane.setExecution(true);
						await h.run();
						expect(writes.filter((w) => w.phase === "spent")).toEqual([]);
						h.scenario.captureNull = false;
						h.nowRef.ms = SLATE_NOW + 7_300_000;
						await h.run();
						expect(h.phase("entry_recovery_dropped")).toEqual([
							expect.objectContaining({ reason: "witness_expired" }),
						]);
						await h.lane.stop("handover");
					});
				});

				it("a control Off while a restored record waits still spends it", async () => {
					const r = riskState();
					const { h, writes } = bootWithJournal(r);
					await h.lane.recoveryReady;
					h.scenario.captureNull = true;
					await h.lane.setExecution(true);
					await h.lane.setExecution(false);
					expect(h.phase("entry_recovery_dropped")).toEqual([
						expect.objectContaining({ reason: "control_off" }),
					]);
					expect(writes.some((w) => w.phase === "spent")).toBe(true);
					await h.lane.stop("handover");
				});

				it("logs the scrubbed error class and message of a failed risk read", async () => {
					const r = riskState();
					r.fails.value = true;
					const h = bootLane(r);
					await h.lane.recoveryReady;
					expect(h.phase("risk_read_failed")).toEqual([
						expect.objectContaining({
							reason: "TypeError",
							err_class: "TypeError",
							err: "ledger down",
							consecutive_failures: 1,
						}),
					]);
					await h.lane.stop("handover");
				});
			});
		});

		it("discards a transition before the canary starts instead of banking it", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 2),
				risk: { ...LIMITS, startMs: SLATE_NOW + 60_000 },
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

		it("an Off observer reads no exposure and enable reads it fresh (bug.5180)", async () => {
			let calls = 0;
			let fails = false;
			const h = slateLane({
				maxMarkets: 2,
				live: games.slice(0, 2),
				risk: LIMITS,
				readRisk: () => {
					calls += 1;
					return fails
						? Promise.reject(new Error("risk down"))
						: Promise.resolve({
								nightStartMs: NIGHT,
								nightLossUsd: 0,
								totalLossUsd: 0,
								openCostUsd: 0,
								unmarkedShares: 0,
							});
				},
			});
			// Off: repeated intervals read nothing, yet candidates still arm.
			await h.run();
			await h.run();
			await h.run();
			expect(calls).toBe(0);
			expect(h.phase("risk_reading")).toEqual([]);

			// On: exactly one shared fresh read before any admission.
			await h.control(true);
			await tick();
			expect(calls).toBe(1);

			// Off again: intervals stop reading.
			await h.control(false);
			await h.run();
			await h.run();
			expect(calls).toBe(1);

			// Re-enable on a failing read: no clearance carries over, nothing starts.
			fails = true;
			await h.control(true);
			await tick();
			await h.transition();
			expect(calls).toBe(2);
			expect(h.started).toEqual([]);
			await h.lane.stop();
		});

		it("a read held across Off and On grants no clearance after a failed fresh read (bug.5180)", async () => {
			const healthy = {
				nightStartMs: NIGHT,
				nightLossUsd: 0,
				totalLossUsd: 0,
				openCostUsd: 0,
				unmarkedShares: 0,
			};
			let calls = 0;
			let releaseHeld = (_r: typeof healthy) => {};
			const h = slateLane({
				maxMarkets: 2,
				live: games.slice(0, 2),
				risk: LIMITS,
				readRisk: () => {
					calls += 1;
					if (calls === 1)
						return new Promise((resolve) => {
							releaseHeld = resolve;
						});
					return Promise.reject(new Error("risk down"));
				},
			});
			const firstEnable = h.control(true);
			await tick();
			expect(calls).toBe(1);
			await h.control(false);
			await h.control(true);
			await tick();
			expect(calls).toBe(2);
			releaseHeld(healthy);
			await firstEnable;
			await tick();
			// The stale reading is not adopted: no reading is logged or kept.
			expect(h.phase("risk_reading")).toEqual([]);
			await h.transition();
			await h.transition();
			expect(h.started).toEqual([]);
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
			expect(h.phase("initial_batch_refused")).toEqual([
				expect.objectContaining({
					reason: "control_inactive",
					risk_clear: false,
					control_allowed: null,
				}),
			]);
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
		expect(guardNightStartMs(Date.parse("2026-12-13T02:00:00Z"))).toBe(
			Date.parse("2026-12-12T12:00:00Z"),
		);
		expect(guardNightStartMs(Date.parse("2026-12-12T11:59:59Z"))).toBe(
			Date.parse("2026-12-11T12:00:00Z"),
		);
		expect(guardNightStartMs(Date.parse("2026-12-12T12:00:00Z"))).toBe(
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
		const reading = measureAssignmentRisk({
			nightStartMs: 7,
			night,
			total,
			marks,
		});
		expect(reading.nightStartMs).toBe(7);
		expect(reading.nightLossUsd).toBeCloseTo(1.9, 9);
		expect(reading.totalLossUsd).toBeCloseTo(11.4, 9);
		expect(reading.openCostUsd).toBeCloseTo(11.9, 9);
		expect(reading.unmarkedShares).toBe(4);
	});

	it("stops at the first limit reached: budget, then night, then open cost", () => {
		const limits = {
			nightLossStopUsd: 30,
			lossBudgetUsd: 100,
			maxOpenCostUsd: 100,
			startMs: 0,
		};
		const base = {
			nightStartMs: 0,
			nightLossUsd: 29.99,
			totalLossUsd: 99.99,
			openCostUsd: 99.99,
			unmarkedShares: 0,
		};
		expect(assignmentRiskStop(base, limits)).toBeNull();
		expect(assignmentRiskStop({ ...base, nightLossUsd: 30 }, limits)).toBe(
			"night_loss_stop",
		);
		expect(
			assignmentRiskStop(
				{ ...base, nightLossUsd: 30, totalLossUsd: 100 },
				limits,
			),
		).toBe("loss_budget_spent");
		expect(assignmentRiskStop({ ...base, openCostUsd: 100 }, limits)).toBe(
			"open_cost_cap",
		);
		// A profit is never a stop.
		expect(
			assignmentRiskStop(
				{ ...base, nightLossUsd: -50, totalLossUsd: -50 },
				limits,
			),
		).toBeNull();
	});

	it("reads both exposure windows in one ledger read and moves the night start at noon (bug.5281)", async () => {
		const start = Date.parse("2026-12-13T23:00:00Z");
		const noon = Date.parse("2026-12-14T12:00:00Z");
		let now = noon - 1;
		const calls: Array<[number, number]> = [];
		const read = createAssignmentRiskReader({
			limits: {
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 100,
				startMs: start,
			},
			algorithmId: "poly.market-maker.two-sided",
			exposureWindows: async ({ since, night_since }) => {
				calls.push([since.getTime(), night_since.getTime()]);
				if (calls.length === 2) throw new Error("ledger unavailable");
				const rows = [row(M1, "t1", 10, 6.2)];
				return { night: rows, total: rows };
			},
			readMarks: async () => marks,
			now: () => now,
		});
		const reading = await read();
		expect(reading.nightLossUsd).toBeCloseTo(0.2);
		expect(reading.totalLossUsd).toBe(reading.nightLossUsd);
		await expect(read()).rejects.toThrow("ledger unavailable");
		// Before noon the night starts at the assignment start.
		expect(calls).toEqual([
			[start, start],
			[start, start],
		]);
		now = noon;
		await read();
		expect(calls).toEqual([
			[start, start],
			[start, start],
			[start, noon],
		]);
	});

	it("reads tonight and the canary since its start from one ledger read, and marks each condition once", async () => {
		const reads: Array<[string, string, string]> = [];
		const marked: string[][] = [];
		const read = createAssignmentRiskReader({
			limits: {
				nightLossStopUsd: 30,
				lossBudgetUsd: 100,
				maxOpenCostUsd: 100,
				startMs: Date.parse("2026-12-12T12:00:00Z"),
			},
			algorithmId: "poly.market-maker.two-sided",
			exposureWindows: async (args) => {
				reads.push([
					args.algorithm_id,
					args.since.toISOString(),
					args.night_since.toISOString(),
				]);
				return {
					night: [row(M1, "t1", 10, 6.2)],
					total: [
						row(M1, "t1", 10, 6.2),
						row(M2, "t3", 20, 12),
						row(M2, "t4", 5, 2.5),
					],
				};
			},
			readMarks: async (conditionIds) => {
				marked.push([...conditionIds]);
				return marks;
			},
			now: () => Date.parse("2026-12-14T01:00:00Z"),
		});
		const reading = await read();
		expect(reads).toEqual([
			[
				"poly.market-maker.two-sided",
				"2026-12-12T12:00:00.000Z",
				"2026-12-13T12:00:00.000Z",
			],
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
		readonly acceptingOrders?: boolean;
		readonly volumeUsd?: number;
		readonly seriesSlug?: string | null;
		readonly lifecycleFeed?: "live" | "none" | "unknown";
		readonly lifecyclePhase?: "pre_start" | "live" | "terminal";
	}>;
	readonly sports?: readonly string[];
	readonly startOffsetMs?: number;
	readonly nowMs?: number;
	readonly observationSlots?: number;
	readonly liveSlots?: number;
	readonly lookaheadMs?: number;
	readonly entryPhase?: "live";
	readonly firstEntryWindowMs?: number;
	readonly restored?: MakerEntry | readonly MakerEntry[];
	readonly readConditionTokens?: Parameters<
		typeof startMarketMakerLane
	>[0]["readConditionTokens"];
	readonly onRefresh?: (conditionId: string) => Promise<void> | void;
	readonly holdings?: (conditionId: string) => MarketMakerSessionHoldings;
	readonly visibleIds?: Set<string> | null;
	/** Markets whose universe row has no two-sided book (the kickoff flush). */
	readonly flushedIds?: Set<string>;
	readonly version?: string;
}) {
	const clock = { ms: (opts.nowMs ?? BASE_NOW) + (opts.startOffsetMs ?? 0) };
	const timers: Array<() => void> = [];
	const callbacks = new Map<string, () => void>();
	const bookCallbacks = new Map<string, () => void>();
	const started: string[] = [];
	const stopped: string[] = [];
	const readTokenCalls: string[] = [];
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
		acceptingOrders: m.acceptingOrders ?? true,
		closed: false,
		seriesSlug: m.seriesSlug ?? null,
		lifecycleFeed: m.lifecycleFeed,
		lifecyclePhase: m.lifecyclePhase,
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
	const universeRow = <T extends { conditionId: string }>(c: T) =>
		opts.flushedIds?.has(c.conditionId)
			? { ...c, bestBid: null, bestAsk: null }
			: c;
	const observationSlots = opts.observationSlots ?? 10;
	const liveSlots = opts.liveSlots ?? observationSlots;
	const lane = startMarketMakerLane({
		...(opts.restored
			? {
					restoreEntries: Array.isArray(opts.restored)
						? opts.restored
						: [opts.restored],
					entryJournal: {
						revision: () => 1,
						buildSha: "build",
						scope: {
							billingAccountId: LANE.billingAccountId,
							environment: "candidate-a",
							algorithmId: "poly.market-maker.two-sided",
							configHash: "policy",
							plannerDigest: "planner",
						},
						write: async () => "written" as const,
					},
				}
			: {}),
		lane: {
			...LANE,
			market: {
				kind: "ranked_universe",
				liveSlots,
				paperSlots: 0,
				...(opts.sports !== undefined ? { sports: opts.sports } : {}),
				...(opts.version !== undefined ? { version: opts.version } : {}),
			},
			maxMarkets: liveSlots,
			config: {
				...DEFAULT_MARKET_MAKER_CONFIG,
				observationSlots,
				...(opts.lookaheadMs !== undefined
					? { lookaheadMs: opts.lookaheadMs }
					: {}),
				...(opts.entryPhase !== undefined
					? { entryPhase: opts.entryPhase }
					: {}),
				...(opts.firstEntryWindowMs !== undefined
					? { firstEntryWindowMs: opts.firstEntryWindowMs }
					: {}),
			},
		},
		listGameMarkets: async () =>
			candidates.map((c) => withNormalizedLifecycle(universeRow(c), clock.ms)),
		listUniverse: async () => ({
			markets: (opts.visibleIds
				? candidates.filter((c) => opts.visibleIds?.has(c.conditionId))
				: candidates
			).map((c) => withNormalizedLifecycle(universeRow(c), clock.ms)),
			truncatedByType: {},
			pageCapRows: 2500,
		}),
		readConditionTokens: async (conditionId) => {
			readTokenCalls.push(conditionId);
			if (opts.readConditionTokens)
				return opts.readConditionTokens(conditionId);
			return TOKENS;
		},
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
				refresh: async () => {
					await opts.onRefresh?.(assignment.conditionId);
				},
				bookQuality: () => ({}),
			};
		},
		startJob: (assignment, _facts, initialBatch) => {
			started.push(assignment.conditionId);
			fences.set(assignment.conditionId, () =>
				required(initialBatch).allowsDispatch(),
			);
			const readHoldings = opts.holdings;
			return {
				state: () => "resting",
				...(readHoldings
					? { holdings: () => readHoldings(assignment.conditionId) }
					: {}),
				stop: async () => {
					stopped.push(assignment.conditionId);
				},
			};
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
		stopped,
		readTokenCalls,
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
				fences.set(assignment.conditionId, () =>
					required(initialBatch).allowsDispatch(),
				);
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
				admittedFence = () => required(initialBatch).allowsDispatch();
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

	it("forwards normalized score and sets scoreChangedAtMs only on non-null transitions across polls (task.1791071265)", async () => {
		const startMs = NOW - 60_000;
		let nowMs = startMs + 10_000;
		let score: string | null = " 10-7 ";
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
				"0xscore-transition",
				[
					{ tokenId: TOKEN_A, outcome: "TeamA" },
					{ tokenId: TOKEN_B, outcome: "TeamB" },
				],
			),
			books,
			readMetadata: async () => RULES,
			readGame: async () => ({
				teams: [],
				period: "Q2",
				ended: false,
				score,
				startedAt: new Date(startMs).toISOString(),
				finishedAt: null,
				sport: "nfl",
			}),
			wallNow: () => nowMs,
			logger,
			...noTimers,
		});
		const wakes: number[] = [];
		const unsub = feed.subscribe((at) => wakes.push(at));
		books.emit(top(TOKEN_A, 0.45, 0.46));
		books.emit(top(TOKEN_B, 0.54, 0.55));

		// Initial attach (null -> "10-7") must NOT set scoreChangedAtMs.
		await feed.refresh();
		expect(feed.current()?.game?.score).toBe("10-7");
		expect(feed.current()?.game?.scoreChangedAtMs).toBeUndefined();
		const wakesAfterInit = wakes.length;

		// Same score after trimming whitespace must NOT wake or set scoreChangedAtMs.
		score = "10-7";
		nowMs += 10_000;
		await feed.refresh();
		expect(wakes.slice(wakesAfterInit)).toEqual([]);
		expect(feed.current()?.game?.scoreChangedAtMs).toBeUndefined();

		// Real transition ("10-7" -> "13-7") sets scoreChangedAtMs, wakes immediately, and logs.
		score = "13-7";
		nowMs += 10_000;
		const firstChangeAt = nowMs;
		await feed.refresh();
		expect(wakes.slice(wakesAfterInit)).toEqual([firstChangeAt]);
		expect(feed.current()?.game?.score).toBe("13-7");
		expect(feed.current()?.game?.scoreChangedAtMs).toBe(firstChangeAt);
		expect(
			infos.filter((entry) => entry.phase === "game_state").at(-1),
		).toMatchObject({
			phase: "game_state",
			score: "13-7",
			score_changed_at_ms: firstChangeAt,
		});

		// Transient null/blank retains lastScore and lastScoreChangedAtMs; restore avoids false transition.
		const wakesAfterFirst = wakes.length;
		score = "   ";
		nowMs += 2_000;
		await feed.refresh();
		expect(feed.current()?.game?.score).toBeUndefined();
		expect(feed.current()?.game?.scoreChangedAtMs).toBe(firstChangeAt);
		const wakesAfterNull = wakes.length;
		expect(wakesAfterNull).toBe(wakesAfterFirst + 1);
		score = "13-7";
		nowMs += 2_000;
		await feed.refresh();
		expect(feed.current()?.game?.score).toBe("13-7");
		expect(feed.current()?.game?.scoreChangedAtMs).toBe(firstChangeAt);

		// Transition after transient null ("13-7" -> "16-7") still detects the change.
		score = "16-7";
		nowMs += 10_000;
		const secondChangeAt = nowMs;
		await feed.refresh();
		expect(feed.current()?.game?.score).toBe("16-7");
		expect(feed.current()?.game?.scoreChangedAtMs).toBe(secondChangeAt);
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
				l.ranker_version === "market-ranker/v1.2",
		);
		expect(rankLines).toHaveLength(1);
		expect(rankLines[0]).toMatchObject({
			eligible: 1,
			chosen: [expect.objectContaining({ condition_id: "0xalready-live-atp" })],
		});
		await h.lane.stop();
	});
});

describe("per-account market-ranker version (task.1791071176)", () => {
	const PROD_NOW = Date.parse("2026-12-15T10:00:30Z");
	const NINE_HOURS_MS = 9 * 3_600_000;
	const markets = [
		{
			conditionId: "0xalready-live-atp",
			eventSlug: "nfl-live-2026-12-15",
			sportTag: "nfl",
			startMs: PROD_NOW - 60_000,
			period: "S1",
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
	];

	it("absent version stamps the absent pin on both rank lines", async () => {
		const h = allSportsHarness({
			nowMs: PROD_NOW,
			observationSlots: 1,
			liveSlots: 1,
			lookaheadMs: NINE_HOURS_MS,
			markets,
		});
		await h.prepare();
		const rank = h.lines.filter((l) => l.event === "poly.market_maker.rank");
		expect(rank.length).toBeGreaterThan(0);
		for (const line of rank)
			expect(line.selector_version).toBe("market-ranker/v1.2");
		await h.lane.stop();
	});

	it("a named version drives the account's ranks and every rank line names it", async () => {
		const h = allSportsHarness({
			nowMs: PROD_NOW,
			observationSlots: 1,
			liveSlots: 1,
			lookaheadMs: NINE_HOURS_MS,
			markets,
			version: "market-ranker/v1.1",
		});
		await h.prepare();
		const rank = h.lines.filter((l) => l.event === "poly.market_maker.rank");
		expect(rank.length).toBeGreaterThan(0);
		for (const line of rank)
			expect(line.selector_version).toBe("market-ranker/v1.1");
		const live = rank.filter((l) => l.ranker_version !== undefined);
		expect(live.length).toBeGreaterThan(0);
		for (const line of live)
			expect(line.ranker_version).toBe("market-ranker/v1.1");
		await h.lane.stop();
	});

	it("market-ranker/v1.3 drops spread markets from the universe; the default and v1.2 keep them (task.1791071235)", async () => {
		const start = PROD_NOW + 30 * 60_000;
		const game = (type: string, id: string) => ({
			conditionId: id,
			eventSlug: "nba-bos-nyk-2026-12-22",
			sportTag: "nba",
			sportsMarketType: type,
			startMs: start,
			period: "NS" as const,
			volumeUsd: 50_000,
		});
		const universe = [
			game("moneyline", "0xml"),
			game("spreads", "0xsp"),
			game("totals", "0xtot"),
		];
		const rankLines: Record<string, Record<string, unknown>[]> = {};
		const observedFor = async (version?: string) => {
			const h = allSportsHarness({
				nowMs: PROD_NOW,
				observationSlots: 5,
				liveSlots: 5,
				lookaheadMs: NINE_HOURS_MS,
				markets: universe,
				...(version !== undefined ? { version } : {}),
			});
			await h.prepare();
			const seen = h.observed().sort();
			rankLines[version ?? "absent"] = h.lines.filter(
				(l) =>
					l.event === "poly.market_maker.rank" && l.universe_size !== undefined,
			);
			await h.lane.stop();
			return seen;
		};
		const dflt = await observedFor();
		expect(dflt).toEqual(["0xml", "0xsp", "0xtot"]);
		expect(await observedFor("market-ranker/v1.2")).toEqual(dflt);
		expect(await observedFor("market-ranker/v1.3")).toEqual(["0xml", "0xtot"]);
		// The rank line counts the rows the version's types dropped; the
		// default and v1.2 lines carry no such key.
		const v13Lines = rankLines["market-ranker/v1.3"] ?? [];
		expect(v13Lines.length).toBeGreaterThan(0);
		for (const line of v13Lines) {
			expect(line.type_filtered).toBe(1);
			expect(line.type_filtered_by_type).toEqual({ spreads: 1 });
			expect(line.selector_version).toBe("market-ranker/v1.3");
		}
		for (const key of ["absent", "market-ranker/v1.2"])
			for (const line of rankLines[key] ?? [])
				expect("type_filtered" in line || "type_filtered_by_type" in line).toBe(
					false,
				);
	});

	it("type_filtered counts only the rows the sports allowlist leaves (task.1791071235)", async () => {
		const start = PROD_NOW + 30 * 60_000;
		const h = allSportsHarness({
			nowMs: PROD_NOW,
			observationSlots: 5,
			liveSlots: 5,
			lookaheadMs: NINE_HOURS_MS,
			sports: ["nba"],
			version: "market-ranker/v1.3",
			markets: [
				{
					conditionId: "0xnba-ml",
					eventSlug: "nba-bos-nyk-2026-12-22",
					sportTag: "nba",
					sportsMarketType: "moneyline",
					startMs: start,
					period: "NS",
					volumeUsd: 50_000,
				},
				{
					conditionId: "0xnba-sp",
					eventSlug: "nba-bos-nyk-2026-12-22",
					sportTag: "nba",
					sportsMarketType: "spreads",
					startMs: start,
					period: "NS",
					volumeUsd: 50_000,
				},
				{
					conditionId: "0xepl-sp",
					eventSlug: "epl-ars-che-2026-12-22",
					sportTag: "soccer",
					sportsMarketType: "spreads",
					startMs: start,
					period: "NS",
					volumeUsd: 50_000,
				},
			],
		});
		await h.prepare();
		const lines = h.lines.filter(
			(l) =>
				l.event === "poly.market_maker.rank" && l.universe_size !== undefined,
		);
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			expect(line.type_filtered_by_type).toEqual({ spreads: 1 });
			expect(line.universe_size).toBe(1);
			// bug.5283: the ranking pass's own time rides the line next to the universe size.
			expect(line.rank_ms).toEqual(expect.any(Number));
			expect(line.rank_ms as number).toBeGreaterThanOrEqual(0);
		}
		expect(h.observed()).toEqual(["0xnba-ml"]);
		await h.lane.stop();
	});

	it("an unknown version is refused at lane start", () => {
		expect(() =>
			allSportsHarness({
				nowMs: PROD_NOW,
				markets,
				version: "market-ranker/v9",
			}),
		).toThrow("unknown market-ranker version");
	});

	it("the slate names its version; absent keeps the pre-change digest", () => {
		const input = {
			nowMs: PROD_NOW,
			candidatesCount: 0,
			rankedIds: [],
			marketsById: new Map(),
			preparedIds: new Set<string>(),
			activeIds: new Set<string>(),
		};
		const absent = buildMarketMakerSlateSnapshot(input);
		const named = buildMarketMakerSlateSnapshot({
			...input,
			selectorVersion: "market-ranker/v1.1",
		});
		expect(absent).not.toHaveProperty("selectorVersion");
		expect(named.selectorVersion).toBe("market-ranker/v1.1");
		expect(named.digest).not.toBe(absent.digest);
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

	it("a held game read (same observation, same sequence) keeps readiness through a missed poll; a null observation drops it (bug.5275)", async () => {
		const startMs = BASE_NOW + 30_000;
		const clock = { ms: BASE_NOW };
		const callbacks = new Map<string, () => void>();
		const bookCallbacks = new Map<string, () => void>();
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
		const market = (id: string): MarketMakerGameMarket => ({
			conditionId: id,
			eventId: `evt-${id}`,
			eventSlug: `epl-${id}-2026-12-15`,
			marketSlug: `epl-${id}-ml`,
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
		});
		const candidates = [market("0xsoc-held"), market("0xsoc-null")];
		// One observation object per feed; a held read is this same object, presented again.
		const observations = new Map<
			string,
			{
				market: MarketMakerGameMarket | null;
				observedAtMs: number;
				sequence: number;
			}
		>();
		const poll = (id: string, good: boolean) => {
			const prior = observations.get(id);
			observations.set(id, {
				market: good
					? withNormalizedLifecycle(
							required(candidates.find((c) => c.conditionId === id)),
							clock.ms,
						)
					: null,
				observedAtMs: clock.ms,
				sequence: (prior?.sequence ?? 0) + 1,
			});
		};
		for (const c of candidates) poll(c.conditionId, true);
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
			createFeed: (assignment) => ({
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
				gameObservation: () => observations.get(assignment.conditionId) ?? null,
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
			}),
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

		// Healthy polls every 10 s up to +30 s, each a new good observation.
		for (let i = 0; i < 3; i++) {
			clock.ms += 10_000;
			for (const c of candidates) {
				poll(c.conditionId, true);
				bookCallbacks.get(c.conditionId)?.();
				callbacks.get(c.conditionId)?.();
			}
			await settle();
		}
		expect(lines.some((l) => l.phase === "entry_readiness_lost")).toBe(false);

		// A poll is missed. Held: the same observation, same sequence, presented again.
		// Null: today's handling of the failed poll.
		clock.ms += 10_000;
		poll("0xsoc-null", false);
		callbacks.get("0xsoc-held")?.();
		callbacks.get("0xsoc-null")?.();
		await settle();
		const lost = lines.filter((l) => l.phase === "entry_readiness_lost");
		expect(lost).toEqual([
			expect.objectContaining({
				condition_id: "0xsoc-null",
				reason: "game_read_unavailable",
			}),
		]);

		// The Residual: the next good read lands 20.5 s after the held one, past the
		// 2-period limit, so the held session still ends at game_poll_gap.
		clock.ms += 10_500;
		poll("0xsoc-held", true);
		callbacks.get("0xsoc-held")?.();
		await settle();
		expect(
			lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" && l.condition_id === "0xsoc-held",
			),
		).toEqual([expect.objectContaining({ reason: "game_poll_gap" })]);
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
				fences.set(assignment.conditionId, () =>
					required(initialBatch).allowsDispatch(),
				);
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

	it("evaluates the live entry phase: a never-armed game in play enters only when the adapter calls it live", () => {
		const startMs = BASE_NOW - 10 * 60_000;
		const tokens = [
			{ tokenId: "tok-a", outcome: "Yes" },
			{ tokenId: "tok-b", outcome: "No" },
		] as const;
		const candidate = {
			eventId: "evt-lp",
			eventSlug: "epl-a-b-2026-12-15",
			requiresLivePeriod: true,
			startMs,
			ready: false,
			tokens,
		};
		const market = (period: string, ended = false): MarketMakerGameMarket =>
			withNormalizedLifecycle({
				conditionId: "0xlp",
				question: "A vs B",
				slug: "a-b",
				eventId: "evt-lp",
				eventSlug: "epl-a-b-2026-12-15",
				sportTag: "soccer",
				requiresLivePeriod: true,
				closed: false,
				acceptingOrders: true,
				tokens: [...tokens],
				state: {
					id: "g-lp",
					startedAt: new Date(startMs).toISOString(),
					live: false,
					ended,
					period,
					elapsed: null,
				},
			});
		const evaluate = (
			m: MarketMakerGameMarket,
			entryPhase?: "live",
			factsFailure: { reason: string } | null = null,
		) =>
			evaluateCandidateObservation({
				conditionId: "0xlp",
				candidate,
				market: m,
				observedAtMs: BASE_NOW,
				previousReadMs: null,
				gameGapLimitMs: 120_000,
				factsFailure,
				...(entryPhase ? { entryPhase } : {}),
			});
		expect(evaluate(market("1H"), "live")).toEqual({
			lifecycle: "ready_to_enter",
		});
		expect(evaluate(market("1H"))).toEqual({
			lifecycle: "dropped",
			reason: "not_live_at_start",
		});
		expect(evaluate(market("2H"), "live")).toEqual({
			lifecycle: "dropped",
			reason: "not_live_at_start",
		});
		expect(evaluate(market("1H", true), "live").lifecycle).toBe("dropped");
		// A clock past the start with no live phase is not in-play evidence.
		const unlabelled: MarketMakerGameMarket = {
			...market("1H"),
			requiresLivePeriod: false,
			sportTag: "nba",
			lifecyclePhase: undefined,
			state: {
				...required(market("1H").state),
				period: null,
				startedAt: new Date(BASE_NOW - 40 * 60_000).toISOString(),
			},
		};
		expect(
			evaluateCandidateObservation({
				conditionId: "0xlp",
				candidate: {
					...candidate,
					requiresLivePeriod: false,
					startMs: BASE_NOW - 40 * 60_000,
				},
				market: unlabelled,
				observedAtMs: BASE_NOW,
				previousReadMs: BASE_NOW - 10_000,
				gameGapLimitMs: 120_000,
				factsFailure: null,
				entryPhase: "live",
			}),
		).toEqual({ lifecycle: "dropped", reason: "not_live_at_start" });
		expect(
			evaluate(market("1H"), "live", { reason: "book_one_sided" }),
		).toEqual({ lifecycle: "dropped", reason: "book_one_sided" });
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

	it("computes slotCapacityUsd headroom, bounds risk polling to 60s, and stamps risk_stopped on rank logs", async () => {
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 50,
				maxOpenCostUsd: 100,
				openCostUsd: 20,
				targetLiveSlots: 4,
			}),
		).toBe(20);
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 4,
			}),
		).toBe(10);
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 110,
				targetLiveSlots: 4,
			}),
		).toBe(0);
		// Bounds & NaN/Infinity guards: non-finite, non-positive limits/slots, and negative openCostUsd clamp.
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: -50,
				targetLiveSlots: 4,
			}),
		).toBe(10);
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 50,
				maxOpenCostUsd: 100,
				openCostUsd: -50,
				targetLiveSlots: 4,
			}),
		).toBe(25);
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 0,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 2,
			}),
		).toBe(0);
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: -10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 2,
			}),
		).toBe(0);
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: -5,
				openCostUsd: -20,
				targetLiveSlots: 2,
			}),
		).toBe(0);
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 0,
				openCostUsd: 0,
				targetLiveSlots: 2,
			}),
		).toBe(0);
		expect(
			slotCapacityUsd({
				configuredMarketCapUsd: 10,
				maxOpenCostUsd: 100,
				openCostUsd: 0,
				targetLiveSlots: 0,
			}),
		).toBe(0);
		expect(
			slotCapacityUsd({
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
			expect(slotCapacityUsd(invalid)).toBe(0);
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
			},
			listUniverse: async () => ({
				markets: liveMarkets,
				truncatedByType: {},
				pageCapRows: 2_500,
			}),
			listGameMarkets: async () => liveMarkets,
			readConditionTokens: async () => [...tokens],
			guard: createAssignmentRiskGuard({
				limits: {
					nightLossStopUsd: 30,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 100,
					startMs: BASE_NOW - 60_000,
				},
				read: async () => ({
					nightStartMs: guardNightStartMs(clock.ms),
					nightLossUsd: 0,
					totalLossUsd: 0,
					openCostUsd,
					unmarkedShares: 0,
				}),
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
		// Risk polling cadence clamped to 60s even when selectEveryMs is 180s; first tick snaps to lane phase.
		const expectedPhase = gamePollPhaseMs("acct:prod-test", 60_000);
		expect(expectedPhase).toBe(37_220);
		expect(delays[0]).toBe(expectedPhase);
		const firstRank = lines.find(
			(l) =>
				l.event === "poly.market_maker.rank" &&
				l.ranker_version === "market-ranker/v1.2",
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
			rank_ms: expect.any(Number),
		});

		// Fire first scheduled timer at its exact wall-clock phase to assert the clamped 60s full-period follow-up.
		clock.ms += delays[0] ?? 0;
		timers.shift()?.();
		await settle();
		expect(delays[1]).toBe(60_000);

		// Both concurrent sessions start at t = +60s and receive effective marketCapUsd = (100 - 20) / 4 = 20.
		clock.ms = BASE_NOW + 60_000;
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
		clock.ms = BASE_NOW + expectedPhase + 60_000;
		openCostUsd = 100;
		liveMarkets = [q1a, q1b];
		lines.length = 0;
		timers.shift()?.();
		await settle();
		expect(delays[2]).toBe(60_000);
		expect(
			lines.find(
				(l) =>
					l.event === "poly.market_maker.rank" &&
					l.ranker_version === "market-ranker/v1.2",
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

describe("market-maker entry config hash stamp (task.1791071163)", () => {
	async function decideWith(assignment: typeof ASSIGNMENT) {
		const { books, feed } = feedWith(
			recordedGame("2026-12-11T00:30:00Z", "Q2"),
		);
		books.emit(top(TOKEN_A, 0.45, 0.46));
		books.emit(top(TOKEN_B, 0.54, 0.55));
		await feed.refresh();
		const decide = createMarketMakerDecider({
			assignment,
			targetId: marketMakerTargetId(CONDITION),
			implementationRevision: "0123456789abcdef0123456789abcdef01234567",
			plannerDigest: "f".repeat(40),
			facts: feed,
			readMarketExposure: async () => [],
			now: () => NOW,
		});
		const decision = await decide(decideInput);
		feed.stop();
		return decision;
	}

	it("stamps makerConfigHash(lane.config) on every assignment of the lane", () => {
		const hash = makerConfigHash(LANE.config);
		expect(hash).toMatch(/^sha256:[a-f0-9]{64}$/);
		expect(ASSIGNMENT.entryConfigHash).toBe(hash);
		const other = marketMakerAssignment(LANE, "0xother", [
			{ tokenId: TOKEN_A, outcome: "A" },
		]);
		expect(other.entryConfigHash).toBe(hash);
		const changed = marketMakerAssignment(
			{ ...LANE, config: { ...LANE.config, marketCapUsd: 77 } },
			CONDITION,
			[{ tokenId: TOKEN_A, outcome: "A" }],
		);
		expect(changed.entryConfigHash).not.toBe(hash);
	});

	it("carries the entry hash on the decision; it equals the decision hash when no cap rewrite happens", async () => {
		const decision = await decideWith(ASSIGNMENT);
		expect(decision.entryConfigHash).toBe(ASSIGNMENT.entryConfigHash);
		expect(decision.carry().lineage.config_hash).toBe(
			ASSIGNMENT.entryConfigHash,
		);
	});

	it("keeps the entry hash across the guard's slot-cap rewrite while the decision hash moves", async () => {
		const rewritten = {
			...ASSIGNMENT,
			config: { ...ASSIGNMENT.config, marketCapUsd: 49.63 },
		};
		const base = await decideWith(ASSIGNMENT);
		const moved = await decideWith(rewritten);
		expect(moved.entryConfigHash).toBe(base.entryConfigHash);
		expect(moved.carry().lineage.config_hash).not.toBe(
			base.carry().lineage.config_hash,
		);
	});

	it("leaves the field absent when the assignment carries none (ABSENT_IS_OLD)", async () => {
		const { entryConfigHash: _drop, ...bare } = ASSIGNMENT;
		const decision = await decideWith(bare);
		expect("entryConfigHash" in decision).toBe(false);
	});
});

describe("armed witness inside its entry window is not an eviction victim (bug.5287)", () => {
	const T0 = Date.parse("2026-12-15T10:00:00Z");
	const NINE_HOURS_MS = 9 * 3_600_000;
	const market = (conditionId: string, startMs: number, sport = "nfl") => ({
		conditionId,
		eventSlug: `${sport}-${conditionId.slice(2)}-2026-12-15`,
		sportTag: sport,
		startMs,
		period: null as string | null,
		volumeUsd: 5_000,
	});
	// The kickoff flush drops the armed market from the ranked universe (no_book)
	// while it stays armed; a newcomer then needs the only slot.
	async function flushedAtStart(offsetAfterStartMs: number, slots = 1) {
		const startMs = T0 + 20_000;
		const visibleIds = new Set(["0xarmed"]);
		const flushedIds = new Set<string>();
		const h = allSportsHarness({
			nowMs: T0,
			observationSlots: slots,
			liveSlots: slots,
			lookaheadMs: NINE_HOURS_MS,
			visibleIds,
			flushedIds,
			markets: [
				// The game has not started on the feed yet (explicit pre-start period),
				// so the lane waits for the live transition read.
				{ ...market("0xarmed", startMs), period: "Scheduled" },
				market("0xnew", T0 + 60_000, "nhl"),
				market("0xfar", T0 + 3_600_000, "mlb"),
			],
		});
		await h.prepare();
		if (slots > 1) {
			visibleIds.add("0xfar");
			await h.run();
		}
		expect(h.observed()).toContain("0xarmed");
		// Game reads keep arriving every few seconds, as the live feed does.
		while (h.clock.ms + 4_000 < startMs + offsetAfterStartMs) {
			h.advanceTo(h.clock.ms + 4_000);
			await h.poll();
		}
		h.advanceTo(startMs + offsetAfterStartMs);
		await h.poll();
		flushedIds.add("0xarmed");
		visibleIds.add("0xnew");
		await h.run();
		return h;
	}

	it("keeps the armed witness and makes the newcomer wait when no other victim exists", async () => {
		const h = await flushedAtStart(6_000);
		expect(h.observed()).toEqual(["0xarmed"]);
		await h.lane.stop();
	});

	it("evicts it as before once its window has closed (a delayed game stays evictable)", async () => {
		const h = await flushedAtStart(31_000);
		expect(h.observed()).toEqual(["0xnew"]);
		await h.lane.stop();
	});

	it("takes another prepared market's slot for the newcomer and keeps the armed witness", async () => {
		const h = await flushedAtStart(6_000, 2);
		// The newcomer takes the far market's slot, not the armed witness's.
		expect(h.observed().sort()).toEqual(["0xarmed", "0xnew"]);
		await h.lane.stop();
	});
});

describe("lane enforces rankerVersion.maxMarketsPerEvent (task.1791071302)", () => {
	const T0 = Date.parse("2026-12-25T15:00:00Z");
	const EVENT_A = "nba-lal-bos-2026-12-25";
	const EVENT_B = "nba-nyk-mia-2026-12-25";
	const IDLE_HOLDINGS: MarketMakerSessionHoldings = Object.freeze({
		state: "blocked",
		ownedOrders: 0,
		placingOrders: 0,
		unsettledOrders: 0,
		recentFills: 0,
		lastDecision: { quoting: false, reason: "missing_facts" },
		inventory: { shares: 0, openOrders: 0, unreconciledFills: 0 },
	});
	const mkt = (
		conditionId: string,
		eventSlug: string,
		overrides: Partial<{
			sportsMarketType: string;
			startMs: number;
			period: string | null;
			ended: boolean | null;
			acceptingOrders: boolean;
			volumeUsd: number;
		}> = {},
	) => ({
		conditionId,
		eventSlug,
		sportTag: "nba",
		sportsMarketType: overrides.sportsMarketType ?? "moneyline",
		startMs: overrides.startMs ?? T0 + 60_000,
		period: overrides.period ?? "Scheduled",
		ended: overrides.ended ?? false,
		acceptingOrders: overrides.acceptingOrders ?? true,
		volumeUsd: overrides.volumeUsd ?? 10_000,
	});
	const entry = (
		conditionId: string,
		eventSlug: string,
		phase: "active" | "armed",
		startMs = T0 - 60_000,
	): MakerEntry => ({
		conditionId,
		revision: 1,
		phase,
		eventId: `evt-${conditionId}`,
		eventSlug,
		sport: "nba",
		requiresLivePeriod: true,
		startMs,
		endMs: startMs + 6 * 3_600_000,
		tokens: TOKENS,
		armedAtMs: T0 - 10_000,
		enteredAtMs: phase === "active" ? T0 - 5_000 : null,
		expiresAtMs: startMs + 6 * 3_600_000,
	});

	it("1. v1.5 active session on eventA blocks prepare() of sibling even after leaving visibleIds or across live/pre_start", async () => {
		const visibleIds = new Set(["0xa_ml"]);
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			entryPhase: "live",
			observationSlots: 4,
			liveSlots: 4,
			visibleIds,
			markets: [
				mkt("0xa_ml", EVENT_A, {
					startMs: T0 - 60_000,
					period: "LIVE",
					volumeUsd: 50_000,
				}),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					startMs: T0 + 60_000,
					period: "Scheduled",
					volumeUsd: 20_000,
				}),
				mkt("0xb_ml", EVENT_B, {
					startMs: T0 + 60_000,
					period: "Scheduled",
					volumeUsd: 10_000,
				}),
			],
		});
		await h.prepare();
		expect(h.started).toEqual(["0xa_ml"]);
		// Drop active moneyline from visibleIds and surface pre_start spread on eventA.
		visibleIds.clear();
		visibleIds.add("0xa_sp");
		visibleIds.add("0xb_ml");
		h.readTokenCalls.length = 0;
		await h.run();
		expect(h.observed()).not.toContain("0xa_sp");
		expect(h.readTokenCalls).not.toContain("0xa_sp");
		expect(h.observed()).toContain("0xb_ml");
		await h.lane.stop();
	});

	it("2. v1.5 immediate liveEntry promotion in observe(id) blocks a pre_start sibling on eventA in the same scan", async () => {
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			entryPhase: "live",
			observationSlots: 4,
			liveSlots: 4,
			markets: [
				mkt("0xa_ml", EVENT_A, {
					startMs: T0 - 60_000,
					period: "LIVE",
					volumeUsd: 50_000,
				}),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					startMs: T0 + 120_000,
					period: "Scheduled",
					volumeUsd: 30_000,
				}),
			],
		});
		await h.prepare();
		expect(h.started).toEqual(["0xa_ml"]);
		expect(h.observed()).not.toContain("0xa_sp");
		expect(h.readTokenCalls).not.toContain("0xa_sp");
		await h.lane.stop();
	});

	it("3a. v1.5 sibling entering sessions during await readConditionTokens(id) prevents slot_evicted and 2nd session", async () => {
		const visibleIds = new Set(["0xa_ml", "0xb_far"]);
		let holder: ReturnType<typeof allSportsHarness> | undefined;
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			observationSlots: 2,
			liveSlots: 2,
			visibleIds,
			lookaheadMs: 9 * 3_600_000,
			readConditionTokens: async (id) => {
				if (id === "0xa_sp" && holder) {
					const ml = required(
						holder.candidates.find((c) => c.conditionId === "0xa_ml"),
					);
					ml.state.period = "LIVE";
					holder.clock.ms = T0 + 20_000;
					await holder.poll("0xa_ml");
				}
				return TOKENS;
			},
			markets: [
				mkt("0xa_ml", EVENT_A, {
					startMs: T0 + 20_000,
					period: "Scheduled",
					volumeUsd: 10_000,
				}),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					startMs: T0 + 120_000,
					period: "Scheduled",
					volumeUsd: 90_000,
				}),
				mkt("0xb_far", EVENT_B, {
					startMs: T0 + 3_600_000,
					period: "Scheduled",
					volumeUsd: 5_000,
				}),
			],
		});
		holder = h;
		await h.prepare();
		expect(h.observed().sort()).toEqual(["0xa_ml", "0xb_far"]);
		// Hide 0xa_ml from universe while keeping it prepared, then introduce higher-ranked 0xa_sp.
		visibleIds.delete("0xa_ml");
		visibleIds.add("0xa_sp");
		await h.run();
		expect(h.started).toEqual(["0xa_ml"]);
		expect(h.observed()).toContain("0xb_far");
		expect(h.observed()).not.toContain("0xa_sp");
		expect(h.lines.filter((l) => l.reason === "slot_evicted")).toEqual([]);
		await h.lane.stop();
	});

	it("3b. v1.5 sibling entering sessions during await facts.refresh() discards 2nd line on eventA", async () => {
		const visibleIds = new Set(["0xa_ml"]);
		let holder: ReturnType<typeof allSportsHarness> | undefined;
		let finishRefresh!: () => void;
		const refreshDone = new Promise<void>((resolve) => {
			finishRefresh = resolve;
		});
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			observationSlots: 3,
			liveSlots: 3,
			visibleIds,
			onRefresh: async (id) => {
				if (id === "0xa_sp" && holder) {
					const ml = required(
						holder.candidates.find((c) => c.conditionId === "0xa_ml"),
					);
					ml.state.period = "LIVE";
					holder.clock.ms = T0 + 20_000;
					await holder.poll("0xa_ml");
					finishRefresh();
				}
			},
			markets: [
				mkt("0xa_ml", EVENT_A, {
					startMs: T0 + 20_000,
					period: "Scheduled",
					volumeUsd: 10_000,
				}),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					startMs: T0 + 120_000,
					period: "Scheduled",
					volumeUsd: 20_000,
				}),
			],
		});
		holder = h;
		await h.prepare();
		expect(h.observed()).toEqual(["0xa_ml"]);
		visibleIds.delete("0xa_ml");
		visibleIds.add("0xa_sp");
		await h.run();
		await refreshDone;
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(h.started).toEqual(["0xa_ml"]);
		expect(h.observed()).not.toContain("0xa_sp");
		await h.lane.stop();
	});

	it("4. v1.5 deferred active record on eventA blocks prepare() without dropping the deferred record", async () => {
		// 0xb_ml fills the sole live slot so 0xa_ml stays genuinely deferred (slate_full).
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			observationSlots: 3,
			liveSlots: 1,
			visibleIds: new Set(["0xa_sp", "0xc-ml"]),
			restored: [
				entry("0xb_ml", EVENT_B, "active"),
				entry("0xa_ml", EVENT_A, "active"),
			],
			markets: [
				mkt("0xb_ml", EVENT_B, {
					startMs: T0 - 60_000,
					period: "LIVE",
				}),
				mkt("0xa_ml", EVENT_A, {
					startMs: T0 - 60_000,
					period: "LIVE",
				}),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					startMs: T0 + 60_000,
					period: "Scheduled",
				}),
				mkt("0xc-ml", "nba-gsw-phx-2026-12-25", {
					startMs: T0 + 60_000,
					period: "Scheduled",
				}),
			],
		});
		await h.lane.recoveryReady;
		await h.prepare();
		expect(h.started).toEqual(["0xb_ml"]);
		expect(h.lane.recoveryMarkets().has("0xa_ml")).toBe(true);
		expect(h.lines.filter((l) => l.phase === "entry_recovery_dropped")).toEqual(
			[],
		);
		expect(h.observed()).not.toContain("0xa_sp");
		expect(h.readTokenCalls).not.toContain("0xa_sp");
		expect(h.observed()).toContain("0xc-ml");
		await h.lane.stop("handover");
	});

	it("5. v1.5 between-scan sibling callback blocked in admitEntryOpportunity() with reason event_cap and zero SLOT_YIELD on eventB", async () => {
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			observationSlots: 3,
			liveSlots: 2,
			firstEntryWindowMs: 30_000,
			visibleIds: new Set(),
			holdings: () => IDLE_HOLDINGS,
			// Start slightly in the past inside firstEntryWindowMs so bug.5287 keeps
			// both restored armed witnesses in `selected` across h.prepare().
			restored: [
				entry("0xb_ml", EVENT_B, "active"),
				entry("0xa_ml", EVENT_A, "armed", T0 - 5_000),
				entry("0xa_sp", EVENT_A, "armed", T0 - 5_000),
			],
			markets: [
				mkt("0xb_ml", EVENT_B, {
					startMs: T0 - 60_000,
					period: "LIVE",
					volumeUsd: 50_000,
				}),
				mkt("0xa_ml", EVENT_A, {
					startMs: T0 - 5_000,
					period: "Scheduled",
					volumeUsd: 20_000,
				}),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					startMs: T0 - 5_000,
					period: "Scheduled",
					volumeUsd: 10_000,
				}),
			],
		});
		await h.lane.recoveryReady;
		await h.prepare();
		expect(h.started).toEqual(["0xb_ml"]);
		expect(h.observed().sort()).toEqual(["0xa_ml", "0xa_sp"]);
		// Explicit Scheduled poll clears unseenPregame on both restored armed witnesses.
		h.clock.ms = T0 + 500;
		await h.poll("0xa_ml");
		await h.poll("0xa_sp");
		// Both eventA armed witnesses transition live between scans (advance clock so observe() does not deduplicate).
		h.clock.ms = T0 + 1_000;
		for (const id of ["0xa_ml", "0xa_sp"]) {
			required(h.candidates.find((c) => c.conditionId === id)).state.period =
				"LIVE";
		}
		await h.poll("0xa_ml");
		expect(h.started).toEqual(["0xb_ml", "0xa_ml"]);
		h.clock.ms = T0 + 1_500;
		await h.poll("0xa_sp");
		expect(h.started).toEqual(["0xb_ml", "0xa_ml"]);
		expect(h.stopped).toEqual([]);
		expect(h.lines).toContainEqual(
			expect.objectContaining({
				phase: "entry_discarded",
				condition_id: "0xa_sp",
				reason: "event_cap",
			}),
		);
		await h.lane.stop();
	});

	it("6. v1.5 failed prepare() does not consume the event slot; slug normalization matches and empty slug never collides", async () => {
		const visibleIds = new Set(["0xa_null"]);
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			entryPhase: "live",
			observationSlots: 4,
			liveSlots: 4,
			visibleIds,
			readConditionTokens: async (id) => {
				if (id === "0xa_null") return null;
				if (id === "0xa_throw") throw new Error("gamma down");
				return TOKENS;
			},
			markets: [
				mkt("0xa_null", EVENT_A, { volumeUsd: 90_000 }),
				mkt("0xa_throw", EVENT_A, {
					sportsMarketType: "totals",
					volumeUsd: 80_000,
				}),
				mkt("0xa_ok", `  ${EVENT_A.toUpperCase()}  `, {
					sportsMarketType: "spreads",
					startMs: T0 - 60_000,
					period: "LIVE",
					volumeUsd: 70_000,
				}),
				mkt("0xa_dup", EVENT_A, {
					sportsMarketType: "moneyline",
					startMs: T0 + 60_000,
					period: "Scheduled",
					volumeUsd: 60_000,
				}),
			],
		});
		await h.prepare();
		expect(h.observed()).toEqual([]);
		// Second failed prepare (throws) also consumes no slot.
		visibleIds.clear();
		visibleIds.add("0xa_throw");
		await h.run();
		expect(h.observed()).toEqual([]);
		// Third candidate on the same normalized event succeeds and enters live.
		visibleIds.clear();
		visibleIds.add("0xa_ok");
		await h.run();
		expect(h.started).toEqual(["0xa_ok"]);
		// Case/whitespace-normalized sibling on eventA is blocked.
		visibleIds.clear();
		visibleIds.add("0xa_dup");
		h.readTokenCalls.length = 0;
		await h.run();
		expect(h.observed()).not.toContain("0xa_dup");
		expect(h.readTokenCalls).not.toContain("0xa_dup");
		await h.lane.stop();

		// Empty/whitespace slug on a deferred active record never collides with a valid event.
		const empty = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			observationSlots: 3,
			liveSlots: 3,
			visibleIds: new Set(["0xa_ml"]),
			restored: entry("0xempty_active", "   ", "active"),
			markets: [
				mkt("0xempty_active", "   ", {
					startMs: T0 - 60_000,
					period: "LIVE",
					acceptingOrders: false,
				}),
				mkt("0xa_ml", EVENT_A, { period: "Scheduled" }),
			],
		});
		await empty.lane.recoveryReady;
		await empty.prepare();
		expect(empty.observed()).toEqual(["0xa_ml"]);
		await empty.lane.stop("handover");
	});

	it("7. v1.5 armed witness inside firstEntryWindowMs (bug.5287) stays selected and blocks sibling without readConditionTokens", async () => {
		const startMs = T0 + 20_000;
		const visibleIds = new Set(["0xa_ml"]);
		const flushedIds = new Set<string>();
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			observationSlots: 2,
			liveSlots: 2,
			lookaheadMs: 9 * 3_600_000,
			visibleIds,
			flushedIds,
			markets: [
				mkt("0xa_ml", EVENT_A, { startMs, period: "Scheduled" }),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					startMs: T0 + 60_000,
					period: "Scheduled",
				}),
			],
		});
		await h.prepare();
		expect(h.observed()).toEqual(["0xa_ml"]);
		while (h.clock.ms + 4_000 < startMs + 6_000) {
			h.advanceTo(h.clock.ms + 4_000);
			await h.poll();
		}
		h.advanceTo(startMs + 6_000);
		await h.poll();
		flushedIds.add("0xa_ml");
		visibleIds.add("0xa_sp");
		h.readTokenCalls.length = 0;
		await h.run();
		expect(h.observed()).toEqual(["0xa_ml"]);
		expect(h.readTokenCalls).not.toContain("0xa_sp");
		await h.lane.stop();
	});

	it("8. v1.4 (maxMarketsPerEvent undefined) prepares both lines on eventA unchanged", async () => {
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.4",
			observationSlots: 4,
			liveSlots: 4,
			markets: [
				mkt("0xa_ml", EVENT_A, { volumeUsd: 50_000 }),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					volumeUsd: 30_000,
				}),
			],
		});
		await h.prepare();
		expect(h.observed().sort()).toEqual(["0xa_ml", "0xa_sp"]);
		await h.lane.stop();
	});

	it("9. HELD_PRESERVATION: two already-active restored sessions on eventA stay alive while blocking a 3rd line", async () => {
		const h = allSportsHarness({
			nowMs: T0,
			version: "market-ranker/v1.5",
			observationSlots: 4,
			liveSlots: 3,
			visibleIds: new Set(["0xa_tot"]),
			restored: [
				entry("0xa_ml", EVENT_A, "active"),
				entry("0xa_sp", EVENT_A, "active"),
			],
			markets: [
				mkt("0xa_ml", EVENT_A, { startMs: T0 - 60_000, period: "LIVE" }),
				mkt("0xa_sp", EVENT_A, {
					sportsMarketType: "spreads",
					startMs: T0 - 60_000,
					period: "LIVE",
				}),
				mkt("0xa_tot", EVENT_A, {
					sportsMarketType: "totals",
					startMs: T0 + 60_000,
					period: "Scheduled",
				}),
			],
		});
		await h.lane.recoveryReady;
		await h.prepare();
		await h.run();
		expect(h.started.sort()).toEqual(["0xa_ml", "0xa_sp"]);
		expect(h.stopped).toEqual([]);
		expect(h.observed()).not.toContain("0xa_tot");
		expect(h.readTokenCalls).not.toContain("0xa_tot");
		await h.lane.stop("handover");
	});
});

describe("bug.5345 fail-closed no_live_feed and RN1-A1 US pre-kickoff safety", () => {
	it("excludes lifecycleFeed=none from prepared/liveCandidates and does not re-arm finished games", async () => {
		const startMs = BASE_NOW - 114 * 60_000;
		const h = allSportsHarness({
			entryPhase: "live",
			markets: [
				{
					conditionId: "0xbkkbl-goy-mob",
					eventSlug: "bkkbl-goy-mob-2026-12-25",
					sportTag: "bkkbl",
					seriesSlug: "kbl",
					lifecycleFeed: "none",
					lifecyclePhase: "live",
					startMs,
					period: "NS",
					ended: null,
					volumeUsd: 133_090,
				},
			],
		});
		await h.prepare();
		expect(h.observed()).toEqual([]);
		expect(h.started).toEqual([]);
		expect(h.readTokenCalls).toEqual([]);
		expect(h.lines).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					event: "poly.market_maker.rank",
					excluded_by_reason: expect.objectContaining({ no_live_feed: 1 }),
				}),
			]),
		);
		await h.lane.stop();
	});

	it("immediately drops armed candidate on lifecycleFeed=none without preserving 2h slot and revokes unarmed with no_live_feed", async () => {
		const startMs = BASE_NOW + 60_000;
		const h = allSportsHarness({
			entryPhase: "live",
			restored: [],
			markets: [
				{
					conditionId: "0xbkkbl-seo-seo2",
					eventSlug: "bkkbl-seo-seo2-2026-12-25",
					sportTag: "bkkbl",
					seriesSlug: "kbl",
					lifecycleFeed: "unknown",
					startMs,
					period: "NS",
					ended: null,
					volumeUsd: 127_607,
				},
			],
		});
		await h.lane.recoveryReady;
		await h.prepare();
		expect(h.observed()).toEqual(["0xbkkbl-seo-seo2"]);
		expect(
			h.lines.some(
				(l) =>
					l.phase === "entry_ready" && l.condition_id === "0xbkkbl-seo-seo2",
			),
		).toBe(true);

		// Advance 47m past startTime (inside 2h delayed-prestart window) and flip adapter probe to "none".
		h.clock.ms = startMs + 47 * 60_000;
		required(h.candidates[0]).lifecycleFeed = "none";
		await h.poll("0xbkkbl-seo-seo2");

		expect(h.observed()).toEqual([]);
		expect(h.started).toEqual([]);
		expect(h.lines).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					phase: "entry_readiness_lost",
					condition_id: "0xbkkbl-seo-seo2",
					reason: "no_live_feed",
				}),
				expect.objectContaining({
					phase: "entry_revoked",
					condition_id: "0xbkkbl-seo-seo2",
					revoke_phase: "unarmed",
					reason: "no_live_feed",
				}),
			]),
		);
		await h.lane.stop();
	});

	it("RN1-A1 negative falsifier: delayed US nba-2026 market with period=NS, rising volume, and lifecycleFeed=live stays strictly blocked", async () => {
		const startMs = BASE_NOW + 60_000;
		const h = allSportsHarness({
			entryPhase: "live",
			markets: [
				{
					conditionId: "0xnba-sas-nyk",
					eventSlug: "nba-sas-nyk-2026-12-25",
					sportTag: "nba",
					seriesSlug: "nba-2026",
					lifecycleFeed: "live",
					startMs,
					period: "NS",
					ended: null,
					volumeUsd: 250_000,
				},
			],
		});
		await h.prepare();
		expect(h.observed()).toEqual(["0xnba-sas-nyk"]);

		// Simulate 25-minute broadcast/tip-off delay (polling every 10s) with rising volume while period remains NS.
		const delayEndMs = startMs + 25 * 60_000;
		while (h.clock.ms < delayEndMs) {
			h.clock.ms = Math.min(h.clock.ms + 10_000, delayEndMs);
			required(h.candidates[0]).volumeUsd =
				250_000 + (h.clock.ms - BASE_NOW) / 100;
			await h.poll("0xnba-sas-nyk");
		}

		expect(h.started).toEqual([]);
		expect(h.observed()).toEqual(["0xnba-sas-nyk"]);
		expect(
			h.lines.filter(
				(l) =>
					l.phase === "entry_readiness_lost" &&
					l.condition_id === "0xnba-sas-nyk",
			),
		).toEqual([]);
		await h.lane.stop();
	});

	it("lifecycleFeed=unknown fails safe identically to absent (preserves delayed pre_start guard, zero live entry)", async () => {
		const startMs = BASE_NOW + 60_000;
		const h = allSportsHarness({
			entryPhase: "live",
			markets: [
				{
					conditionId: "0xnew-league",
					eventSlug: "newlg-a-b-2026-12-25",
					sportTag: "newlg",
					seriesSlug: "newlg-2026",
					lifecycleFeed: "unknown",
					startMs,
					period: "NS",
					ended: null,
					volumeUsd: 50_000,
				},
			],
		});
		await h.prepare();
		expect(h.observed()).toEqual(["0xnew-league"]);
		h.clock.ms = startMs + 15 * 60_000;
		await h.poll("0xnew-league");
		expect(h.started).toEqual([]);
		expect(h.observed()).toEqual(["0xnew-league"]);
		await h.lane.stop();
	});
});

describe("lane tick wall-clock phase staggering and rank_dropped_count (task.1791071407)", () => {
	it("staggers recurring lane ticks to distinct wall-clock phases, re-snaps after stalls, guards non-positive periods, and logs rank_dropped_count", async () => {
		const settle = async () => {
			for (let i = 0; i < 4; i++) {
				await new Promise((resolve) => setImmediate(resolve));
			}
		};
		const makeLane = (opts: {
			billingAccountId: string;
			laneName: string;
			selectEveryMs: number;
			markets?: MarketMakerGameMarket[];
		}) => {
			const clock = { ms: BASE_NOW };
			const delays: number[] = [];
			const timers: (() => void)[] = [];
			const lines: Record<string, unknown>[] = [];
			const capture = {
				debug() {},
				info(obj: unknown) {
					lines.push(obj as Record<string, unknown>);
				},
				warn(obj: unknown) {
					lines.push(obj as Record<string, unknown>);
				},
				error(obj: unknown) {
					lines.push(obj as Record<string, unknown>);
				},
				child() {
					return capture;
				},
			};
			const lane = startMarketMakerLane({
				lane: {
					lane: opts.laneName,
					billingAccountId: opts.billingAccountId,
					createdByUserId: "user",
					venue: "paper",
					market: { kind: "ranked_universe", liveSlots: 2, paperSlots: 0 },
					config: { ...DEFAULT_MARKET_MAKER_CONFIG, observationSlots: 2 },
					maxMarkets: 2,
				},
				listUniverse: async () => ({
					markets: opts.markets ?? [],
					truncatedByType: {},
					pageCapRows: 2_500,
				}),
				listGameMarkets: async () => opts.markets ?? [],
				readConditionTokens: async () => [
					{ tokenId: "tok-a", outcome: "Yes" },
					{ tokenId: "tok-b", outcome: "No" },
				],
				createFeed: (assignment) => ({
					current: () => ({
						conditionId: assignment.conditionId,
						tokens: [],
						game: null,
					}),
					gameObservation: () => ({ market: null, observedAtMs: clock.ms }),
					subscribeGame: () => () => {},
					subscribe: () => () => {},
					refresh: async () => {},
					stop: () => {},
					gameGapLimitMs: 120_000,
				}),
				startJob: () => ({ state: () => "resting", stop: async () => {} }),
				logger: capture,
				now: () => clock.ms,
				selectEveryMs: opts.selectEveryMs,
				setTimeout: ((fn: () => void, ms: number) => {
					delays.push(ms);
					timers.push(fn);
					return 0;
				}) as unknown as typeof globalThis.setTimeout,
				clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
			});
			return { lane, clock, delays, timers, lines };
		};

		const phaseA = gamePollPhaseMs("acct-1:lane-a", 60_000);
		const phaseB = gamePollPhaseMs("acct-2:lane-b", 60_000);
		expect(phaseA).not.toBe(phaseB);

		const a = makeLane({
			billingAccountId: "acct-1",
			laneName: "lane-a",
			selectEveryMs: 60_000,
		});
		const b = makeLane({
			billingAccountId: "acct-2",
			laneName: "lane-b",
			selectEveryMs: 60_000,
		});
		await settle();
		expect(a.delays[0]).toBe(phaseA);
		expect(b.delays[0]).toBe(phaseB);

		// Normal tick fires on phase and reschedules full 60_000 ms period.
		a.clock.ms += a.delays[0] ?? 0;
		a.timers.shift()?.();
		b.clock.ms += b.delays[0] ?? 0;
		b.timers.shift()?.();
		await settle();
		expect(a.delays[1]).toBe(60_000);
		expect(b.delays[1]).toBe(60_000);

		// Stall exceeding 60_000 ms (+95_000 ms) re-snaps each lane back onto its own wall-clock phase.
		a.clock.ms += 95_000;
		a.timers.shift()?.();
		b.clock.ms += 95_000;
		b.timers.shift()?.();
		await settle();
		expect((a.clock.ms + (a.delays[2] ?? 0)) % 60_000).toBe(
			(BASE_NOW + phaseA) % 60_000,
		);
		expect((b.clock.ms + (b.delays[2] ?? 0)) % 60_000).toBe(
			(BASE_NOW + phaseB) % 60_000,
		);
		expect(a.delays[2]).toBeGreaterThan(0);
		expect(b.delays[2]).toBeGreaterThan(0);

		await a.lane.stop();
		await b.lane.stop();

		// Non-positive period guard produces 0 delay (never NaN).
		const zero = makeLane({
			billingAccountId: "acct-z",
			laneName: "lane-zero",
			selectEveryMs: 0,
		});
		await settle();
		expect(zero.delays[0]).toBe(0);
		expect(Number.isNaN(zero.delays[0])).toBe(false);
		await zero.lane.stop();

		// logRank emits rank_dropped_count when universe.eligible passes but rankMarkets drops the row.
		const droppedMarket: MarketMakerGameMarket = {
			conditionId: "0xlow-liq",
			eventId: "e-low",
			eventSlug: "nba-low-2026-12-15",
			marketSlug: "nba-low",
			sportsMarketType: "moneyline",
			acceptingOrders: true,
			closed: false,
			endDate: new Date(BASE_NOW + 7_200_000).toISOString(),
			volumeUsd: 100, // below minVolumeUsd ($5,000)
			tickSize: 0.01,
			sportTag: "nba",
			bestBid: 0.48,
			bestAsk: 0.5,
			liquidityUsd: 100, // below minLiquidityUsd ($3,000)
			negRisk: false,
			outcomeCount: 2,
			tokens: [
				{ tokenId: "tok-a", outcome: "Yes" },
				{ tokenId: "tok-b", outcome: "No" },
			],
			state: {
				id: "g-low",
				teams: [],
				period: "Q1",
				live: true,
				ended: false,
				score: null,
				startedAt: new Date(BASE_NOW - 60_000).toISOString(),
				finishedAt: null,
				sport: "nba",
			},
		};
		const rankLane = makeLane({
			billingAccountId: "acct-r",
			laneName: "lane-rank",
			selectEveryMs: 60_000,
			markets: [droppedMarket],
		});
		await rankLane.lane.setExecution(true);
		await settle();
		const rankLine = rankLane.lines.find(
			(l) =>
				l.event === "poly.market_maker.rank" &&
				l.ranker_version === "market-ranker/v1.2",
		);
		expect(rankLine).toMatchObject({
			eligible: 1,
			rank_dropped_count: 1,
			chosen: [],
		});
		await rankLane.lane.stop();
	});
});
