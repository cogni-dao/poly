// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Market-maker facts feed and lane (task.1791071054): planner facts from book
 * and rule sources plus Gamma game state (a recorded `/markets` reply,
 * 2026-12-10), the live-NBA selector and the lane's market selection loop;
 * the slate of concurrent sessions and its `slate_full` refusal
 * (task.1791071066).
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { parseGammaMarketGames } from "@/adapters/server/market-data/gamma-live-game";
import { resolveMarketMakerLane } from "@/bootstrap/jobs/market-maker-quote.job";
import {
	createMarketMakerFactsFeed,
	gameFromState,
	listLiveNbaMoneylines,
	type MarketMakerBookUpdate,
	type MarketMakerGameMarket,
	selectLiveNbaMoneyline,
} from "@/features/copy-trade/market-maker-lane/facts-feed";
import {
	MARKET_MAKER_SLATE_MAX_MARKETS,
	marketMakerAssignment,
	marketMakerSlateSize,
	planMarketMakerSlate,
	startMarketMakerLane,
} from "@/features/copy-trade/market-maker-lane/lane";
import {
	DEFAULT_MARKET_MAKER_CONFIG,
	type MarketMakerTokenMetadata,
} from "@/features/copy-trade/market-maker/plan";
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
	it("resolves candidate-a to the live flagship at a 20 USD market cap; production starts nothing", () => {
		expect(resolveMarketMakerLane("candidate-a")).toEqual({
			ok: true,
			lane: {
				lane: "candidate-a",
				billingAccountId: "cbc751e0-e86f-48bb-9655-891e2be67ba5",
				venue: "live",
				market: { kind: "first_live_nba_moneyline" },
				config: {
					...DEFAULT_MARKET_MAKER_CONFIG,
					marketCapUsd: 20,
					sizeShares: 5,
				},
			},
		});
		expect(resolveMarketMakerLane("production")).toEqual({
			ok: false,
			reason: "lane_disabled",
		});
		expect(
			resolveMarketMakerLane("candidate-a", {
				"candidate-a": {
					billingAccountId: null,
					venue: "live",
					market: LANE.market,
				},
			}),
		).toEqual({ ok: false, reason: "assignment_unset" });
		// The paper path stays available by config.
		expect(
			resolveMarketMakerLane("candidate-a", {
				"candidate-a": {
					billingAccountId: LANE.billingAccountId,
					venue: "paper",
					market: LANE.market,
				},
			}),
		).toMatchObject({
			ok: true,
			lane: { venue: "paper", config: DEFAULT_MARKET_MAKER_CONFIG },
		});
	});

	function startLane(nowRef: { ms: number }, current: { value: boolean }) {
		const retries: Array<() => void> = [];
		const started: string[] = [];
		const stoppedFeeds: number[] = [];
		const lane = startMarketMakerLane({
			lane: LANE,
			isCurrent: () => current.value,
			listMoneylines: async () =>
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
			listMoneylines: async () =>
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
			listMoneylines: async () =>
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

	it("defaults to one market and never exceeds ten", () => {
		expect(marketMakerSlateSize(undefined)).toBe(1);
		expect(marketMakerSlateSize(0)).toBe(1);
		expect(marketMakerSlateSize(50)).toBe(MARKET_MAKER_SLATE_MAX_MARKETS);
		expect(
			planMarketMakerSlate({
				live: ids,
				active: new Set(),
				finished: new Set(),
				maxMarkets: 50,
			}).admit,
		).toHaveLength(10);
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
			listMoneylines: async () => games,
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
		const refusals = () =>
			lines.filter((line) => line.reason === "slate_full");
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
			lane: { ...LANE, maxMarkets: opts.maxMarkets },
			listMoneylines: async () => {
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
			h.phase("market_pending").some((l) => l.reason === "no_live_nba_moneyline"),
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
});
