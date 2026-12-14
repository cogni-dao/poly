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
import { describe, expect, it } from "vitest";

import { parseGammaMarketGames } from "@/adapters/server/market-data/gamma-live-game";
import { resolveMarketMakerLane } from "@/bootstrap/jobs/market-maker-quote.job";
import {
	bookUpdateFromRead,
	createClockSkewMeter,
} from "@/bootstrap/jobs/market-maker-sources";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerTokenMetadata,
} from "@/features/copy-trade/market-maker/plan";
import {
	createMarketMakerFactsFeed,
	gameFromState,
	listLiveCanaryMarkets,
	listLiveNbaMoneylines,
	listLiveNbaMoneylinesAndTotals,
	listLiveSoccerTeamWinsAndSpreads,
	type MarketMakerBookUpdate,
	type MarketMakerGameMarket,
	selectLiveNbaMoneyline,
} from "@/features/copy-trade/market-maker-lane/facts-feed";
import {
	MARKET_MAKER_LIVE_SLATE_MAX_MARKETS,
	MARKET_MAKER_SLATE_MAX_MARKETS,
	marketMakerAssignment,
	marketMakerSlateSize,
	planMarketMakerSlate,
	startMarketMakerLane,
} from "@/features/copy-trade/market-maker-lane/lane";
import {
	createMarketMakerRiskReader,
	type MarketMakerRiskLimits,
	type MarketMakerRiskReading,
	marketMakerNightStartMs,
	marketMakerRiskStop,
	measureMarketMakerRisk,
} from "@/features/copy-trade/market-maker-lane/risk";
import { createMarketMakerDecider } from "@/features/copy-trade/market-maker-runtime";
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

describe("market-maker facts feed", () => {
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
	it("binds a validated local account to the fixed conservative policy only locally", () => {
		const account = "11111111-1111-4111-8111-111111111111";
		expect(resolveMarketMakerLane("local", undefined, account)).toEqual([
			expect.objectContaining({
				ok: true,
				lane: expect.objectContaining({
					billingAccountId: account,
					venue: "live",
					maxMarkets: 1,
					config: expect.objectContaining({ marketCapUsd: 5, sizeShares: 5 }),
					risk: {
						nightLossStopUsd: 5,
						lossBudgetUsd: 5,
						maxOpenCostUsd: 5,
						canaryStartMs: 0,
					},
				}),
			}),
		]);
		expect(resolveMarketMakerLane("local", undefined, "bad")).toEqual([
			{ ok: false, lane: "local", reason: "lane_disabled" },
		]);
		expect(resolveMarketMakerLane("preview", undefined, account)).toEqual([
			{ ok: false, lane: "preview", reason: "lane_disabled" },
		]);
		expect(resolveMarketMakerLane("production", undefined, account)).toEqual(
			resolveMarketMakerLane("production"),
		);
		expect(resolveMarketMakerLane("production", undefined, "bad")).toEqual(
			resolveMarketMakerLane("production"),
		);
	});
	it("resolves candidate-a to the broad canary on the live flagship (ranked universe, 20 USD per market, twenty markets, no paper slots; production on its flagship; the canary limits, the realized-leg cap off) and no paper twin; preview starts nothing", () => {
		const config = {
			...DEFAULT_MARKET_MAKER_CONFIG,
			marketCapUsd: 20,
			sizeShares: 5,
			realizedLegCap: false,
		};
		expect(resolveMarketMakerLane("candidate-a")).toEqual([
			{
				ok: true,
				lane: {
					lane: "candidate-a",
					billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
					venue: "live",
					market: { kind: "ranked_universe", liveSlots: 12, paperSlots: 0 },
					config,
					maxMarkets: 20,
					risk: {
						nightLossStopUsd: 30,
						lossBudgetUsd: 100,
						maxOpenCostUsd: 100,
						canaryStartMs: Date.parse("2026-12-12T12:00:00Z"),
					},
				},
			},
		]);
		// story.5039: production quotes on its flagship, top 8, with the canary
		// limits on a budget clock that starts at production enablement.
		expect(resolveMarketMakerLane("production")).toEqual([
			{
				ok: true,
				lane: {
					lane: "production",
					billingAccountId: "2aa53f4c-65bd-40af-8b53-b41722e39d4f",
					venue: "live",
					market: { kind: "ranked_universe", liveSlots: 8, paperSlots: 0 },
					config,
					maxMarkets: 20,
					risk: {
						nightLossStopUsd: 30,
						lossBudgetUsd: 100,
						maxOpenCostUsd: 100,
						canaryStartMs: Date.parse("2026-12-13T08:00:00Z"),
					},
				},
			},
		]);
		expect(resolveMarketMakerLane("preview")).toEqual([
			{ ok: false, lane: "preview", reason: "lane_disabled" },
		]);
		expect(resolveMarketMakerLane(undefined)).toEqual([
			{ ok: false, lane: "local", reason: "lane_disabled" },
		]);
		expect(
			resolveMarketMakerLane("candidate-a", {
				"candidate-a": [
					{
						billingAccountId: null,
						venue: "live",
						market: LANE.market,
					},
				],
			}),
		).toEqual([{ ok: false, lane: "candidate-a", reason: "assignment_unset" }]);
		// A second, named assignment resolves to its own lane label.
		expect(
			resolveMarketMakerLane("candidate-a", {
				"candidate-a": [
					{ billingAccountId: "live-1", venue: "live", market: LANE.market },
					{
						name: "paper",
						billingAccountId: LANE.billingAccountId,
						venue: "paper",
						market: LANE.market,
						maxMarkets: 50,
					},
				],
			}).map((r) => (r.ok ? [r.lane.lane, r.lane.maxMarkets] : r.reason)),
		).toEqual([
			["candidate-a", undefined],
			["candidate-a:paper", 50],
		]);
		// The paper path stays available by config.
		expect(
			resolveMarketMakerLane("candidate-a", {
				"candidate-a": [
					{
						billingAccountId: LANE.billingAccountId,
						venue: "paper",
						market: LANE.market,
					},
				],
			}),
		).toMatchObject([
			{
				ok: true,
				lane: { venue: "paper", config: DEFAULT_MARKET_MAKER_CONFIG },
			},
		]);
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

	it("retries selection until a live NBA game exists, then starts one session", async () => {
		const nowRef = { ms: Date.parse("2026-12-10T23:58:00Z") };
		const h = startLane(nowRef, { value: true });
		await tick();
		expect(h.started).toEqual([]);
		expect(h.retries).toHaveLength(1);
		nowRef.ms = Date.parse("2026-12-11T00:10:00Z");
		h.retries[0]?.();
		await tick();
		expect(h.started).toHaveLength(1);
		await h.lane.stop();
	});

	it("after the final, cancels through the session, then quotes the next live game", async () => {
		const nowRef = { ms: Date.parse("2026-12-11T00:10:00Z") };
		const retries: Array<() => void> = [];
		const started: string[] = [];
		const stopped: string[] = [];
		const ended = new Set<string>();
		const lane = startMarketMakerLane({
			lane: LANE,
			listGameMarkets: async () =>
				parseGammaMarketGames(gamma.moneylines).map((game) =>
					game.state
						? { ...game, state: { ...game.state, period: "Q1" } }
						: game,
				),
			readConditionTokens: async () => [
				{ tokenId: TOKEN_A, outcome: "A" },
				{ tokenId: TOKEN_B, outcome: "B" },
			],
			createFeed: (assignment) => ({
				current: () => ({
					conditionId: assignment.conditionId,
					tokens: [],
					game: {
						startedAtMs: 0,
						ended: ended.has(assignment.conditionId),
						period: "Q4",
						observedAtMs: nowRef.ms,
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
			logger: silent,
			now: () => nowRef.ms,
			setTimeout: ((fn: () => void) => {
				retries.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const run = async () => {
			const next = retries.shift();
			next?.();
			await tick();
		};
		await tick();
		expect(started).toHaveLength(1);
		const first = started[0] as string;
		await run(); // still live: keep quoting
		expect(stopped).toEqual([]);
		ended.add(first);
		await run(); // first sight of the final: the session cancels via game_over
		expect(stopped).toEqual([]);
		await run(); // second sight: stop it and pick the next live game
		expect(stopped).toEqual([first]);
		expect(started).toHaveLength(2);
		expect(started[1]).not.toBe(first);
		await lane.stop();
		expect(stopped).toEqual([first, started[1]]);
	});

	it("a lane stop during a market switch waits for the old session's cancels", async () => {
		const nowRef = { ms: Date.parse("2026-12-11T00:10:00Z") };
		const retries: Array<() => void> = [];
		let releaseOldStop: () => void = () => {};
		let oldStopDone = false;
		let ended = false;
		const lane = startMarketMakerLane({
			lane: LANE,
			listGameMarkets: async () =>
				parseGammaMarketGames(gamma.moneylines).map((game) =>
					game.state
						? { ...game, state: { ...game.state, period: "Q1" } }
						: game,
				),
			readConditionTokens: async () => [
				{ tokenId: TOKEN_A, outcome: "A" },
				{ tokenId: TOKEN_B, outcome: "B" },
			],
			createFeed: (assignment) => ({
				current: () => ({
					conditionId: assignment.conditionId,
					tokens: [],
					game: {
						startedAtMs: 0,
						ended,
						period: "Q4",
						observedAtMs: nowRef.ms,
					},
				}),
				subscribe: () => () => {},
				stop() {},
				refresh: async () => {},
				bookQuality: () => ({}),
			}),
			startJob: () => ({
				state: () => "resting",
				stop: () =>
					new Promise<void>((resolve) => {
						releaseOldStop = () => {
							oldStopDone = true;
							resolve();
						};
					}),
			}),
			logger: silent,
			now: () => nowRef.ms,
			setTimeout: ((fn: () => void) => {
				retries.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		await tick();
		ended = true;
		retries.shift()?.();
		await tick();
		retries.shift()?.(); // second sight of the final: the switch starts
		await tick();
		let laneStopped = false;
		const stopping = lane.stop().then(() => {
			laneStopped = true;
		});
		await tick();
		expect(laneStopped).toBe(false);
		releaseOldStop();
		await stopping;
		expect(oldStopDone).toBe(true);
		expect(laneStopped).toBe(true);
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

	it("runs ten sessions, refuses the eleventh once a minute, admits it after a final, and stops all", async () => {
		const nowRef = { ms: SLATE_NOW };
		const timers: Array<() => void> = [];
		const started: string[] = [];
		const stopped: string[] = [];
		const ended = new Set<string>();
		const lines: Array<Record<string, unknown>> = [];
		const capture = {
			debug() {},
			info(fields: Record<string, unknown>) {
				lines.push(fields);
			},
			warn() {},
			error() {},
			child() {
				return capture;
			},
		};
		const lane = startMarketMakerLane({
			lane: { ...LANE, maxMarkets: 10 },
			listGameMarkets: async () => games,
			readConditionTokens: async () => [
				{ tokenId: TOKEN_A, outcome: "A" },
				{ tokenId: TOKEN_B, outcome: "B" },
			],
			createFeed: (assignment) => ({
				current: () => ({
					conditionId: assignment.conditionId,
					tokens: [],
					game: {
						startedAtMs: 0,
						ended: ended.has(assignment.conditionId),
						period: "Q4",
						observedAtMs: nowRef.ms,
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
			now: () => nowRef.ms,
			setTimeout: ((fn: () => void) => {
				timers.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const refusals = () => lines.filter((line) => line.reason === "slate_full");
		const run = async () => {
			timers.shift()?.();
			await tick();
		};
		await tick();
		expect(started).toEqual(ids.slice(0, 10));
		expect(refusals()).toEqual([
			expect.objectContaining({
				phase: "market_refused",
				condition_id: ids[10],
				active_markets: 10,
				max_markets: 10,
			}),
		]);
		expect(timers).toHaveLength(1);
		await run(); // same minute: no second line for the same market
		expect(refusals()).toHaveLength(1);
		nowRef.ms += 60_000;
		await run(); // a minute later: one more line, still never a session
		expect(refusals()).toHaveLength(2);
		expect(started).toHaveLength(10);
		ended.add(ids[3] as string);
		await run(); // first sight of the final: the session cancels via game_over
		expect(stopped).toEqual([]);
		await run(); // second sight: stop it; its slot admits the eleventh
		expect(stopped).toEqual([ids[3]]);
		expect(started).toEqual([...ids.slice(0, 10), ids[10]]);
		expect(refusals()).toHaveLength(2);
		await lane.stop();
		expect([...stopped].sort()).toEqual([...ids].sort());
	});

	/** A slate lane over fake ports; every knob a review finding needs. */
	function slateLane(opts: {
		maxMarkets: number;
		live: readonly MarketMakerGameMarket[];
		listFails?: { value: boolean };
		tokensUnreadable?: ReadonlySet<string>;
		stopRejects?: ReadonlySet<string>;
		risk?: MarketMakerRiskLimits;
		readRisk?: () => Promise<MarketMakerRiskReading>;
		market?: typeof LANE.market | { kind: "live_soccer_then_nba" };
	}) {
		const nowRef = { ms: SLATE_NOW };
		const timers: Array<() => void> = [];
		const started: string[] = [];
		const stopped: string[] = [];
		const ended = new Set<string>();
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
				maxMarkets: opts.maxMarkets,
				...(opts.market ? { market: opts.market } : {}),
				...(opts.risk ? { risk: opts.risk } : {}),
			},
			...(opts.readRisk ? { readRisk: opts.readRisk } : {}),
			listGameMarkets: async () => {
				if (opts.listFails?.value) throw new TypeError("gamma down");
				return opts.live;
			},
			readConditionTokens: async (conditionId) =>
				opts.tokensUnreadable?.has(conditionId)
					? null
					: [
							{ tokenId: TOKEN_A, outcome: "A" },
							{ tokenId: TOKEN_B, outcome: "B" },
						],
			createFeed: (assignment) => ({
				current: () => ({
					conditionId: assignment.conditionId,
					tokens: [],
					game: {
						startedAtMs: 0,
						ended: ended.has(assignment.conditionId),
						period: "Q4",
						observedAtMs: nowRef.ms,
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
						if (opts.stopRejects?.has(assignment.conditionId)) {
							throw new Error("cancel failed");
						}
					},
				};
			},
			logger: capture,
			now: () => nowRef.ms,
			setTimeout: ((fn: () => void) => {
				timers.push(fn);
				return 0;
			}) as unknown as typeof globalThis.setTimeout,
			clearTimeout: (() => {}) as unknown as typeof globalThis.clearTimeout,
		});
		const run = async () => {
			timers.shift()?.();
			await tick();
		};
		const phase = (name: string) => lines.filter((l) => l.phase === name);
		return { lane, nowRef, timers, started, stopped, ended, lines, run, phase };
	}

	it("skips a market whose tokens are unreadable and fills its slot with the next one, logging the skip once a minute", async () => {
		const h = slateLane({
			maxMarkets: 2,
			live: games.slice(0, 4),
			tokensUnreadable: new Set([ids[0] as string]),
		});
		await tick();
		expect(h.started).toEqual([ids[1], ids[2]]);
		expect(h.phase("market_skipped")).toEqual([
			expect.objectContaining({
				reason: "condition_tokens_unavailable",
				condition_id: ids[0],
			}),
		]);
		expect(h.phase("market_refused")).toEqual([
			expect.objectContaining({ reason: "slate_full", condition_id: ids[3] }),
		]);
		expect(h.phase("market_pending")).toEqual([]);
		await h.lane.stop();
	});

	it("logs a failed live list once a minute even when the slate is full", async () => {
		const listFails = { value: false };
		const h = slateLane({ maxMarkets: 1, live: games.slice(0, 2), listFails });
		await tick();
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

	it("says all_live_markets_running when slots are free but every live market already runs", async () => {
		const h = slateLane({ maxMarkets: 10, live: games.slice(0, 2) });
		await tick();
		expect(h.started).toEqual([ids[0], ids[1]]);
		await h.run();
		expect(h.phase("market_pending").at(-1)).toMatchObject({
			reason: "all_live_markets_running",
			active_markets: 2,
		});
		expect(
			h
				.phase("market_pending")
				.some((l) => l.reason === "no_live_nba_moneyline"),
		).toBe(false);
		await h.lane.stop();
	});

	it("keeps ticking after a session stop rejects at the final, and admits the next market", async () => {
		const h = slateLane({
			maxMarkets: 1,
			live: games.slice(0, 2),
			stopRejects: new Set([ids[0] as string]),
		});
		await tick();
		expect(h.started).toEqual([ids[0]]);
		h.ended.add(ids[0] as string);
		await h.run(); // first sight of the final
		await h.run(); // second sight: the stop rejects
		expect(h.stopped).toEqual([ids[0]]);
		expect(h.phase("market_finish_failed")).toEqual([
			expect.objectContaining({ condition_id: ids[0], errorCode: "Error" }),
		]);
		expect(h.started).toEqual([ids[0], ids[1]]);
		expect(h.timers).toHaveLength(1);
		await h.run(); // the lane is still alive
		expect(h.timers).toHaveLength(1);
		await h.lane.stop();
		expect(h.stopped).toEqual([ids[0], ids[1]]);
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

		it("halts every session with one risk_stop line at a 30 USD night loss and holds it until the next night", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 3),
				risk: LIMITS,
				readRisk: r.readRisk,
			});
			await tick();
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
			expect(h.started).toEqual([...ids.slice(0, 3), ...ids.slice(0, 3)]);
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
			await tick();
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
			await tick();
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
			expect(h.started).toEqual([...ids.slice(0, 2), ...ids.slice(0, 2)]);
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
			await tick();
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
			expect(h.started).toHaveLength(6);
			await h.lane.stop();
		});

		it("admits nothing before the canary start, then quotes once it passes", async () => {
			const r = riskState();
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 2),
				risk: { ...LIMITS, canaryStartMs: SLATE_NOW + 60_000 },
				readRisk: r.readRisk,
			});
			await tick();
			expect(h.started).toEqual([]);
			expect(r.calls.value).toBe(0);
			expect(h.phase("market_pending")).toEqual([
				expect.objectContaining({ reason: "canary_not_started" }),
			]);
			h.nowRef.ms += 60_000;
			await h.run();
			expect(h.started).toEqual(ids.slice(0, 2));
			expect(h.phase("risk_reading")).toEqual([
				expect.objectContaining({ night_loss_usd: 0, open_cost_usd: 0 }),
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
			await tick();
			expect(h.started).toEqual(["0xsoc-b", "0xsoc-a"]);
			expect(h.phase("market_refused")).toEqual([
				expect.objectContaining({ reason: "slate_full", condition_id: ids[0] }),
			]);
			await h.lane.stop();
		});

		it("a lane with limits and no reader admits nothing", async () => {
			const h = slateLane({
				maxMarkets: 10,
				live: games.slice(0, 2),
				risk: LIMITS,
			});
			await tick();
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
		return {
			...market(conditionId, event, sportsMarketType, volumeUsd, {
				startedAt: options.startedAt ?? "2026-12-13T01:00:00Z",
				period: options.period ?? "2H",
			}),
			marketSlug,
			tickSize: options.tickSize ?? 0.01,
			sportTag: "soccer",
		};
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
		expect(reading.unmarkedShares).toBe(4);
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
				sportsMarketType: "totals",
				outcomes: '["Over", "Under"]',
				clobTokenIds: '["11", "12"]',
				outcomePrices: '["0.515", "0.485"]',
				volumeNum: 1234.5,
			},
		]);
		expect(parsed).toMatchObject({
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
