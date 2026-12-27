// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import type { MarketMakerEntryConfig } from "@/features/algorithms/market-maker/entry-config";
import {
	createMarketMakerRuntime,
	type MarketMakerFactsFeedHandle,
	type MarketMakerGameMarket,
	type MarketMakerMarketFacts,
	type MarketMakerSessionHandle,
	type MarketMakerSessionHoldings,
	startMarketMakerLane,
} from "@/features/algorithms/market-maker/runtime";
import type { MakerEntry } from "@/ports/maker-entry.port";
import { EVENT_NAMES } from "@/shared/observability/events";

const NOW = 1_800_000_000_000;
const FUTURE_END = NOW + 6 * 3_600_000;
const LIVE_LOOKBACK_MS = 4 * 60 * 60_000;
const COOLDOWN_MS = 15 * 60_000;
const MIN_HOLD_MS = 10 * 60_000;

const REWARDS_CONFIG: MarketMakerEntryConfig = {
	observationSlots: 4,
	lookaheadMs: 3_600_000,
	firstEntryWindowMs: 30_000,
	entryPhase: "always_open_until_expiry",
	pairSum: 0.98,
	levels: 1,
	sizeShares: 10,
	maxSpreadCents: 4,
	inventoryCapShares: 20,
	marketCapUsd: 50,
	realizedLegCap: false,
	engineVersion: "v2",
	minHalfSpreadCents: 1,
	minFairPrice: 0.1,
	maxFairPrice: 0.9,
	maxUnhedgedCostUsd: 25,
	maxHedgePairSum: 0.98,
	hedgeCapBasis: "unmatched",
	rewardsBand: {
		quoteOffsetFraction: 0.35,
		maxQuoteOffsetCents: 1.5,
		staleBookMs: 45_000,
		requoteTicks: 2,
		minHoursToExpiry: 2,
	},
	weatherFloor: { enabled: true },
};

const SPORTS_CONFIG: MarketMakerEntryConfig = {
	observationSlots: 4,
	lookaheadMs: 3_600_000,
	firstEntryWindowMs: 30_000,
	entryPhase: "live",
	pairSum: 0.98,
	levels: 1,
	sizeShares: 10,
	maxSpreadCents: 4,
	inventoryCapShares: 20,
	marketCapUsd: 50,
	realizedLegCap: false,
	engineVersion: "v2",
	minHalfSpreadCents: 1,
	minFairPrice: 0.1,
	maxFairPrice: 0.9,
};

function makeRewardsMarket(
	conditionId: string,
	netExpectedDailyUsd: number | null,
	eventSlug = `evt-${conditionId}`,
): MarketMakerGameMarket {
	return {
		conditionId,
		eventId: null,
		eventSlug,
		marketSlug: `mkt-${conditionId}`,
		tokens: [
			{ tokenId: `yes-${conditionId}`, outcome: "Yes" },
			{ tokenId: `no-${conditionId}`, outcome: "No" },
		],
		sportsMarketType: null,
		acceptingOrders: true,
		closed: false,
		endDate: new Date(FUTURE_END).toISOString(),
		state: null,
		rewardsMeta: {
			maxSpreadCents: 4,
			minSizeShares: 5,
			netExpectedDailyUsd,
		},
		resolutionSource: "https://aviationweather.gov/data/metar/?ids=KLGA",
		groupItemTitle: "70-71°F",
		question: `Will ${conditionId} settle Yes?`,
	};
}

function makeSportsMarket(
	conditionId: string,
	nowMs: number,
): MarketMakerGameMarket {
	return {
		conditionId,
		eventId: `evt-${conditionId}`,
		eventSlug: `nba-${conditionId}`,
		marketSlug: `nba-${conditionId}-ml`,
		tokens: [
			{ tokenId: `yes-${conditionId}`, outcome: "Lakers" },
			{ tokenId: `no-${conditionId}`, outcome: "Celtics" },
		],
		sportsMarketType: "moneyline",
		sportTag: "nba",
		seriesSlug: "nba",
		lifecycleFeed: "live",
		lifecyclePhase: "live",
		openingLive: true,
		acceptingOrders: true,
		closed: false,
		volumeUsd: 100_000,
		liquidityUsd: 25_000,
		tickSize: 0.01,
		outcomeCount: 2,
		negRisk: false,
		bestBid: 0.48,
		bestAsk: 0.52,
		endDate: new Date(nowMs + 3 * 3_600_000).toISOString(),
		state: {
			startedAt: new Date(nowMs - 5 * 60_000).toISOString(),
			ended: false,
			period: "Q1",
			score: "10-8",
		},
	};
}

function makeValidFacts(
	conditionId: string,
	getNow: () => number,
	isSports = false,
): MarketMakerMarketFacts {
	const at = getNow();
	return {
		conditionId,
		tokens: [
			{
				tokenId: `yes-${conditionId}`,
				outcome: isSports ? "Lakers" : "Yes",
				book: {
					bestBid: 0.48,
					bestBidShares: 25,
					bestAsk: 0.52,
					bestAskShares: 30,
					observedAtMs: at,
				},
				metadata: {
					tickSize: 0.01,
					acceptingOrders: true,
					minOrderShares: 5,
					minOrderUsdc: 1,
					observedAtMs: at,
				},
			},
			{
				tokenId: `no-${conditionId}`,
				outcome: isSports ? "Celtics" : "No",
				book: {
					bestBid: 0.48,
					bestBidShares: 25,
					bestAsk: 0.52,
					bestAskShares: 30,
					observedAtMs: at,
				},
				metadata: {
					tickSize: 0.01,
					acceptingOrders: true,
					minOrderShares: 5,
					minOrderUsdc: 1,
					observedAtMs: at,
				},
			},
		],
		game: isSports
			? {
					startedAtMs: at - 5 * 60_000,
					ended: false,
					endedConfirmed: true,
					lifecyclePhase: "live",
					openingLive: true,
					period: "Q1",
					score: "10-8",
					observedAtMs: at,
				}
			: null,
		rewards: isSports ? undefined : { maxSpreadCents: 4, minSizeShares: 5 },
		endDateMs: FUTURE_END,
		externalSignals: { weatherFloor: null, weatherObservedAtMs: null },
	};
}

function makeFeed(
	conditionId: string,
	getNow: () => number,
	isSports = false,
): MarketMakerFactsFeedHandle {
	return {
		current: () => makeValidFacts(conditionId, getNow, isSports),
		refresh: async () => {},
		subscribe: () => () => {},
		subscribeGame: () => () => {},
		subscribeMetadata: () => () => {},
		stop: () => {},
		...(isSports
			? {
					gameGapLimitMs: 20_000,
					gameObservation: () => ({
						observedAtMs: getNow(),
						market: makeSportsMarket(conditionId, getNow()),
					}),
				}
			: {}),
	};
}

function makeHoldings(
	overrides: Partial<MarketMakerSessionHoldings> = {},
): MarketMakerSessionHoldings {
	return {
		state: "ready",
		ownedOrders: 2,
		placingOrders: 0,
		unsettledOrders: 0,
		recentFills: 0,
		lastDecision: { quoting: true, reason: "quoted" },
		inventory: {
			shares: 0,
			yesShares: 0,
			noShares: 0,
			openOrders: 2,
			unreconciledFills: 0,
		},
		...overrides,
	};
}

async function flushMicrotasks(rounds = 8): Promise<void> {
	for (let i = 0; i < rounds; i++) {
		await Promise.resolve();
	}
}

function createHarness(opts: {
	maxMarkets?: number;
	initialHoldings?: MarketMakerSessionHoldings;
	sports?: boolean;
}) {
	let clock = NOW;
	let universe: {
		markets: MarketMakerGameMarket[];
		truncatedByType: Record<string, number>;
		pageCapRows: number | null;
	} = { markets: [], truncatedByType: {}, pageCapRows: null };

	const logs: Array<{
		level: string;
		fields: Record<string, unknown>;
		msg: string;
	}> = [];
	const logger = {
		info: (fields: unknown, msg?: string) =>
			logs.push({
				level: "info",
				fields: (fields ?? {}) as Record<string, unknown>,
				msg: msg ?? "",
			}),
		warn: (fields: unknown, msg?: string) =>
			logs.push({
				level: "warn",
				fields: (fields ?? {}) as Record<string, unknown>,
				msg: msg ?? "",
			}),
		error: (fields: unknown, msg?: string) =>
			logs.push({
				level: "error",
				fields: (fields ?? {}) as Record<string, unknown>,
				msg: msg ?? "",
			}),
		debug: () => {},
		child: () => logger,
	};

	let timerCb: (() => void) | null = null;
	const journalWrites: MakerEntry[] = [];
	const sessionRecords = new Map<
		string,
		{
			holdings: MarketMakerSessionHoldings;
			stop: ReturnType<typeof vi.fn<() => Promise<void>>>;
			state: "ready" | "stopped";
		}
	>();
	const startedOrder: string[] = [];

	const lane = startMarketMakerLane({
		lane: {
			lane: opts.sports ? "sports-test" : "rewards-test",
			billingAccountId: "acct-1",
			createdByUserId: "user-1",
			venue: "paper",
			maxMarkets: opts.maxMarkets ?? 1,
			market: opts.sports
				? {
						kind: "ranked_universe",
						liveSlots: opts.maxMarkets ?? 1,
						paperSlots: 0,
						version: "market-ranker/v1",
					}
				: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v3",
						scoringSlotCapUsd: 40,
					},
			config: opts.sports ? SPORTS_CONFIG : REWARDS_CONFIG,
		},
		entryJournal: {
			scope: {
				billingAccountId: "acct-1",
				environment: "test",
				algorithmId: "poly.market-maker.two-sided",
				configHash: "cfg-hash",
				plannerDigest: "planner-digest",
			},
			revision: () => 1,
			write: async (entry) => {
				journalWrites.push(entry);
				return "written";
			},
			buildSha: "test-sha",
		},
		captureExecution: () => () => true,
		listGameMarkets: async () => [],
		listUniverse: async () => universe,
		readConditionTokens: async (cid) => [
			{ tokenId: `yes-${cid}`, outcome: opts.sports ? "Lakers" : "Yes" },
			{ tokenId: `no-${cid}`, outcome: opts.sports ? "Celtics" : "No" },
		],
		createFeed: (assignment) =>
			makeFeed(assignment.conditionId, () => clock, opts.sports === true),
		startJob: (assignment): MarketMakerSessionHandle => {
			startedOrder.push(assignment.conditionId);
			const rec = {
				holdings: opts.initialHoldings ?? makeHoldings(),
				state: "ready" as "ready" | "stopped",
				stop: vi.fn<() => Promise<void>>(async () => {
					rec.state = "stopped";
				}),
			};
			sessionRecords.set(assignment.conditionId, rec);
			return {
				state: () => rec.state,
				holdings: () => rec.holdings,
				stop: () => rec.stop(),
			};
		},
		logger,
		now: () => clock,
		selectEveryMs: 60_000,
		setTimeout: ((fn: () => void) => {
			timerCb = fn;
			return 1 as unknown as ReturnType<typeof globalThis.setTimeout>;
		}) as unknown as typeof globalThis.setTimeout,
		clearTimeout: (() => {
			timerCb = null;
		}) as unknown as typeof globalThis.clearTimeout,
	});

	return {
		lane,
		logs,
		journalWrites,
		sessionRecords,
		startedOrder,
		setUniverse(
			markets: MarketMakerGameMarket[],
			truncatedByType: Record<string, number> = {},
		) {
			universe = { markets, truncatedByType, pageCapRows: null };
		},
		setClock(next: number) {
			clock = next;
		},
		advanceClock(deltaMs: number) {
			clock += deltaMs;
		},
		setHoldings(cid: string, next: MarketMakerSessionHoldings) {
			const rec = sessionRecords.get(cid);
			if (!rec) throw new Error(`missing session ${cid}`);
			rec.holdings = next;
		},
		async enable() {
			await lane.setExecution(true);
			await flushMicrotasks(12);
		},
		async tick() {
			const cb = timerCb;
			timerCb = null;
			if (cb) cb();
			await flushMicrotasks(16);
		},
		async stop() {
			await lane.stop();
		},
	};
}

describe("MarketMakerRuntime.inventory yesShares/noShares (task.1791071371)", () => {
	const makeRuntimeWithRows = (
		tokens: ReadonlyArray<{ tokenId: string; outcome: string }>,
		rows: ReadonlyArray<{
			target_id: string;
			token_id: string | null;
			executed_shares: number;
			open_orders: number;
		}>,
	) =>
		createMarketMakerRuntime({
			assignment: {
				assignmentId: "mm:test:c1",
				billingAccountId: "acct-1",
				createdByUserId: "user-1",
				conditionId: "c1",
				tokens,
				config: REWARDS_CONFIG,
			},
			targetId: "mm:target",
			facts: {
				current: () => null,
				refresh: async () => {},
				subscribe: () => () => {},
				stop: () => {},
			},
			readMarketExposure: async () =>
				rows.map((r) => ({
					target_id: r.target_id,
					token_id: r.token_id,
					executed_shares: r.executed_shares,
					executed_usdc: 0,
					open_orders: r.open_orders,
					open_usdc: 0,
					last_fill_increase_ms: NOW,
				})),
			now: () => NOW,
		});

	it("computes yesShares and noShares from exposure.rows without extra reads", async () => {
		const runtime = makeRuntimeWithRows(
			[
				{ tokenId: "tok-yes", outcome: "Yes" },
				{ tokenId: "tok-no", outcome: "No" },
			],
			[
				{
					target_id: "mm:target",
					token_id: "tok-yes",
					executed_shares: 12,
					open_orders: 1,
				},
				{
					target_id: "mm:target",
					token_id: "tok-yes",
					executed_shares: 8,
					open_orders: 0,
				},
				{
					target_id: "mm:target",
					token_id: "tok-no",
					executed_shares: 20,
					open_orders: 1,
				},
				{
					target_id: "other:target",
					token_id: "tok-yes",
					executed_shares: 99,
					open_orders: 5,
				},
			],
		);
		await runtime.refreshAccount();
		expect(runtime.inventory()).toEqual({
			shares: 40,
			yesShares: 20,
			noShares: 20,
			openOrders: 2,
			unreconciledFills: 0,
		});
	});

	it("fails closed to null when token_id is null, unrecognized, or assignment tokens are invalid", async () => {
		const nullRow = makeRuntimeWithRows(
			[
				{ tokenId: "tok-yes", outcome: "Yes" },
				{ tokenId: "tok-no", outcome: "No" },
			],
			[
				{
					target_id: "mm:target",
					token_id: null,
					executed_shares: 5,
					open_orders: 0,
				},
			],
		);
		await nullRow.refreshAccount();
		expect(nullRow.inventory()?.yesShares).toBeNull();
		expect(nullRow.inventory()?.noShares).toBeNull();

		const unknownRow = makeRuntimeWithRows(
			[
				{ tokenId: "tok-yes", outcome: "Yes" },
				{ tokenId: "tok-no", outcome: "No" },
			],
			[
				{
					target_id: "mm:target",
					token_id: "tok-other",
					executed_shares: 5,
					open_orders: 0,
				},
			],
		);
		await unknownRow.refreshAccount();
		expect(unknownRow.inventory()?.yesShares).toBeNull();
		expect(unknownRow.inventory()?.noShares).toBeNull();

		const dupTokens = makeRuntimeWithRows(
			[
				{ tokenId: "tok-same", outcome: "Yes" },
				{ tokenId: "tok-same", outcome: "No" },
			],
			[],
		);
		await dupTokens.refreshAccount();
		expect(dupTokens.inventory()?.yesShares).toBeNull();
		expect(dupTokens.inventory()?.noShares).toBeNull();
	});
});

describe("rewards_ranked_universe low-yield slot rotation (task.1791071371)", () => {
	it("never rotates an unhedged leg even at sub-cliff yield or market_cap", async () => {
		const h = createHarness({ maxMarkets: 1 });
		h.setUniverse([makeRewardsMarket("A", 5.0)]);
		await h.enable();
		expect(h.startedOrder).toEqual(["A"]);

		h.setHoldings(
			"A",
			makeHoldings({
				lastDecision: { quoting: false, reason: "market_cap" },
				inventory: {
					shares: 26,
					yesShares: 16,
					noShares: 10,
					openOrders: 1,
					unreconciledFills: 0,
				},
			}),
		);
		h.setUniverse([makeRewardsMarket("A", 0.1), makeRewardsMarket("B", 10.0)]);
		await h.tick();
		await h.tick();
		await h.tick();

		expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();
		expect(h.startedOrder).toEqual(["A"]);
		await h.stop();
	});

	it("never rotates on unknown exposure or in-flight fills/orders", async () => {
		const cases: MarketMakerSessionHoldings[] = [
			makeHoldings({ inventory: null }),
			makeHoldings({
				inventory: {
					shares: 0,
					yesShares: null,
					noShares: null,
					openOrders: 0,
					unreconciledFills: 0,
				},
			}),
			makeHoldings({ placingOrders: 1 }),
			makeHoldings({ unsettledOrders: 1 }),
			makeHoldings({ recentFills: 1 }),
			makeHoldings({
				inventory: {
					shares: 0,
					yesShares: 0,
					noShares: 0,
					openOrders: 0,
					unreconciledFills: 1,
				},
			}),
		];

		for (const badHoldings of cases) {
			const h = createHarness({ maxMarkets: 1 });
			h.setUniverse([makeRewardsMarket("A", 5.0)]);
			await h.enable();
			h.setHoldings("A", badHoldings);
			h.setUniverse([makeRewardsMarket("A", 0.2), makeRewardsMarket("B", 8.0)]);
			await h.tick();
			await h.tick();
			expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();
			expect(h.startedOrder).toEqual(["A"]);
			await h.stop();
		}

		// Terminal refusal also waits while placingOrders / unsettledOrders > 0.
		for (const badTerminal of [
			makeHoldings({
				lastDecision: { quoting: false, reason: "weather_floor_eliminated" },
				placingOrders: 1,
			}),
			makeHoldings({
				lastDecision: { quoting: false, reason: "near_expiry" },
				unsettledOrders: 1,
			}),
		]) {
			const h = createHarness({ maxMarkets: 1 });
			h.setUniverse([makeRewardsMarket("A", 5.0)]);
			await h.enable();
			h.setHoldings("A", badTerminal);
			h.setUniverse([makeRewardsMarket("A", 5.0), makeRewardsMarket("B", 8.0)]);
			await h.tick();
			expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();
			await h.stop();
		}
	});

	it("rotates a balanced paired slot after 2 complete ticks on sub-cliff yield, ignores incomplete scans, and uses 15m cooldown", async () => {
		const h = createHarness({ maxMarkets: 1 });
		h.setUniverse([makeRewardsMarket("A", 5.0)]);
		await h.enable();
		expect(h.startedOrder).toEqual(["A"]);

		h.setHoldings(
			"A",
			makeHoldings({
				ownedOrders: 2,
				inventory: {
					shares: 40,
					yesShares: 20,
					noShares: 20,
					openOrders: 2,
					unreconciledFills: 0,
				},
			}),
		);
		// Tick 1: sub-cliff ($0.40 < $1.00) -> strike 1, no rotation.
		h.setUniverse([makeRewardsMarket("A", 0.4), makeRewardsMarket("B", 4.0)]);
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();

		// Incomplete scan -> strike preserved, no rotation.
		h.setUniverse([makeRewardsMarket("A", 0.4), makeRewardsMarket("B", 4.0)], {
			rewards_degraded: 1,
		});
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();

		// Tick 2 (complete) -> strike 2, rotates A -> B with 15m cooldown.
		const rotateAt = NOW + 60_000;
		h.setClock(rotateAt);
		h.setUniverse([makeRewardsMarket("A", 0.4), makeRewardsMarket("B", 4.0)]);
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).toHaveBeenCalledTimes(1);
		expect(h.startedOrder).toEqual(["A", "B"]);

		const rotLog = h.logs.find(
			(l) =>
				l.fields.event === EVENT_NAMES.POLY_MARKET_MAKER_REWARDS_SLOT_ROTATED,
		);
		expect(rotLog?.fields).toMatchObject({
			condition_id: "A",
			reason: "sub_cliff",
			current_net_daily_usd: 0.4,
			challenger_net_daily_usd: 4.0,
			unmatched_shares: 0,
			for_condition_id: "B",
			terminal: false,
			cooldown_ms: COOLDOWN_MS,
		});

		const spentWrite = [...h.journalWrites]
			.reverse()
			.find((e) => e.conditionId === "A" && e.phase === "spent");
		expect(spentWrite?.expiresAtMs).toBe(rotateAt + COOLDOWN_MS);

		// A stays cooled down during 15m, then becomes re-eligible once cooldown expires.
		h.setHoldings("B", makeHoldings());
		h.setClock(rotateAt + COOLDOWN_MS - 1_000);
		h.setUniverse([makeRewardsMarket("B", 0.2), makeRewardsMarket("A", 9.0)]);
		await h.tick();
		await h.tick();
		expect(h.sessionRecords.get("B")?.stop).not.toHaveBeenCalled();

		h.setClock(rotateAt + COOLDOWN_MS + 1_000);
		await h.tick();
		await h.tick();
		expect(h.sessionRecords.get("B")?.stop).toHaveBeenCalledTimes(1);
		expect(h.startedOrder).toEqual(["A", "B", "A"]);
		await h.stop();
	});

	it("rotates dropped_from_slate after 2 complete ticks and same-event challenger via excludeId", async () => {
		const h = createHarness({ maxMarkets: 1 });
		h.setUniverse([makeRewardsMarket("A", 4.0, "shared-wx-event")]);
		await h.enable();

		// Same eventSlug challenger "B" is allowed when replacing "A".
		h.setUniverse([makeRewardsMarket("B", 5.0, "shared-wx-event")]);
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).toHaveBeenCalledTimes(1);
		expect(h.startedOrder).toEqual(["A", "B"]);
		const rotLog = h.logs.find(
			(l) =>
				l.fields.event === EVENT_NAMES.POLY_MARKET_MAKER_REWARDS_SLOT_ROTATED,
		);
		expect(rotLog?.fields.reason).toBe("dropped_from_slate");
		await h.stop();
	});

	it("enforces 10m hold and max(3x, +$2) on materially_outranked rotation", async () => {
		const h = createHarness({ maxMarkets: 1 });
		h.setUniverse([makeRewardsMarket("A", 2.0)]);
		await h.enable();

		// Before 10m hold, even 4x challenger does not rotate.
		h.setUniverse([makeRewardsMarket("A", 2.0), makeRewardsMarket("B", 8.0)]);
		h.setClock(NOW + MIN_HOLD_MS - 1_000);
		await h.tick();
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();

		// Past 10m, challenger at $5.90 (< 3 * 2.0 = 6.0) still does not rotate.
		h.setClock(NOW + MIN_HOLD_MS + 1_000);
		h.setUniverse([makeRewardsMarket("A", 2.0), makeRewardsMarket("B", 5.9)]);
		await h.tick();
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();

		// Challenger at $6.00 rotates on 2nd consecutive complete tick.
		h.setUniverse([makeRewardsMarket("A", 2.0), makeRewardsMarket("B", 6.0)]);
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).not.toHaveBeenCalled();
		await h.tick();
		expect(h.sessionRecords.get("A")?.stop).toHaveBeenCalledTimes(1);
		expect(h.startedOrder).toEqual(["A", "B"]);
		const rotLog = h.logs.find(
			(l) =>
				l.fields.event === EVENT_NAMES.POLY_MARKET_MAKER_REWARDS_SLOT_ROTATED,
		);
		expect(rotLog?.fields.reason).toBe("materially_outranked");
		await h.stop();
	});

	it("rotates market_cap (when balanced) and terminal refusals permanently until endMs + LIVE_LOOKBACK_MS", async () => {
		for (const reason of [
			"market_cap",
			"weather_floor_eliminated",
			"game_over",
			"near_expiry",
		] as const) {
			const h = createHarness({ maxMarkets: 1 });
			h.setUniverse([makeRewardsMarket("A", 5.0)]);
			await h.enable();

			const unhedged = reason !== "market_cap";
			h.setHoldings(
				"A",
				makeHoldings({
					lastDecision: { quoting: false, reason },
					inventory: {
						shares: unhedged ? 10 : 40,
						yesShares: unhedged ? 10 : 20,
						noShares: unhedged ? 0 : 20,
						openOrders: 0,
						unreconciledFills: 0,
					},
				}),
			);
			h.setUniverse([makeRewardsMarket("A", 5.0), makeRewardsMarket("B", 6.0)]);
			await h.tick();
			expect(h.sessionRecords.get("A")?.stop).toHaveBeenCalledTimes(1);
			expect(h.startedOrder).toEqual(["A", "B"]);

			const spentWrite = [...h.journalWrites]
				.reverse()
				.find((e) => e.conditionId === "A" && e.phase === "spent");
			expect(spentWrite?.expiresAtMs).toBe(FUTURE_END + LIVE_LOOKBACK_MS);

			// Must NOT re-enter after 15m cooldown.
			h.setHoldings("B", makeHoldings());
			h.setClock(NOW + COOLDOWN_MS + 60_000);
			h.setUniverse([
				makeRewardsMarket("B", 0.1),
				makeRewardsMarket("A", 20.0),
			]);
			await h.tick();
			await h.tick();
			expect(h.sessionRecords.get("B")?.stop).not.toHaveBeenCalled();
			await h.stop();
		}
	});

	it("leaves sports ranked_universe lanes completely untouched", async () => {
		const h = createHarness({ maxMarkets: 1, sports: true });
		h.setUniverse([makeSportsMarket("S1", NOW)]);
		await h.enable();
		expect(h.startedOrder).toEqual(["S1"]);

		// Dropped from scan with waiting challenger S2: sports lane holds S1 until final.
		h.setUniverse([makeSportsMarket("S2", NOW)]);
		await h.tick();
		await h.tick();
		await h.tick();
		expect(h.sessionRecords.get("S1")?.stop).not.toHaveBeenCalled();
		expect(h.startedOrder).toEqual(["S1"]);
		await h.stop();
	});
});
