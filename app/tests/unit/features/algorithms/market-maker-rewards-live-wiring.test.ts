// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

import { describe, expect, it, vi } from "vitest";
import { expectsWeatherFloor } from "@/adapters/server/market-data/metar-weather-parser";
import { parseTopFromRestBook } from "@/bootstrap/jobs/rest-book-top";
import {
	planRewardsOverlay,
	staleOwnedRewardsBids,
} from "@/features/algorithms/market-maker";
import type { MarketMakerEntryConfig } from "@/features/algorithms/market-maker/entry-config";
import {
	createRewardsFactsFeed,
	evaluateCandidateObservation,
	evaluateInitialBatchDispatch,
	isSportsRewardsMarket,
	type MarketMakerAssignment,
	type MarketMakerGameMarket,
	type MarketMakerMarketFacts,
	type RewardsEventSumProbReading,
	type RewardsWeatherFloorPort,
	startMarketMakerLane,
	toRewardsFallbackMarket,
} from "@/features/algorithms/market-maker/runtime";
import { createAssignmentRiskReader } from "@/features/assignment-guards/reader";
import type { MakerEntry } from "@/ports/maker-entry.port";

const NOW = 1_800_000_000_000;
const FUTURE_END = NOW + 6 * 3_600_000;
const TOKENS = [
	{ tokenId: "yes-1", outcome: "Yes" },
	{ tokenId: "no-1", outcome: "No" },
] as const;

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

const BASE_ASSIGNMENT: MarketMakerAssignment = {
	assignmentId: "mm:rewards:cond-1",
	billingAccountId: "acct-1",
	createdByUserId: "user-1",
	conditionId: "cond-1",
	tokens: [...TOKENS],
	config: REWARDS_CONFIG,
};

const makeRewardsMarket = (
	overrides: Partial<MarketMakerGameMarket> = {},
): MarketMakerGameMarket => ({
	conditionId: "cond-1",
	eventId: null,
	eventSlug: "nyc-high-temp",
	marketSlug: "nyc-high-temp-70-71",
	tokens: [...TOKENS],
	sportsMarketType: null,
	acceptingOrders: true,
	closed: false,
	endDate: new Date(FUTURE_END).toISOString(),
	state: null,
	rewardsMeta: { maxSpreadCents: 4, minSizeShares: 5 },
	resolutionSource: "https://aviationweather.gov/data/metar/?ids=KLGA",
	groupItemTitle: "70-71°F",
	question: "Will the highest temperature in NYC be between 70-71°F?",
	...overrides,
});

const noopLogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
	child: () => noopLogger,
};

const makeValidFacts = (
	conditionId = "cond-1",
	observedAtMs = NOW,
): MarketMakerMarketFacts => ({
	conditionId,
	tokens: TOKENS.map((t) => ({
		tokenId: t.tokenId,
		outcome: t.outcome,
		book: {
			bestBid: 0.48,
			bestBidShares: 25,
			bestAsk: 0.52,
			bestAskShares: 30,
			observedAtMs,
		},
		metadata: {
			tickSize: 0.01,
			acceptingOrders: true,
			minOrderShares: 5,
			minOrderUsdc: 1,
			observedAtMs,
		},
	})),
	game: null,
	rewards: { maxSpreadCents: 4, minSizeShares: 5 },
	endDateMs: FUTURE_END,
	externalSignals: { weatherFloor: null, weatherObservedAtMs: null },
});

describe("P2 Slice B live rewards wiring (task.1791071367)", () => {
	describe("parseTopFromRestBook", () => {
		it("aggregates duplicate top levels and returns share sizes", () => {
			expect(
				parseTopFromRestBook({
					bids: [
						{ price: "0.45", size: "10" },
						{ price: "0.47", size: "12.5" },
						{ price: "0.47", size: "7.5" },
					],
					asks: [
						{ price: "0.52", size: "8" },
						{ price: "0.51", size: "5" },
						{ price: "0.51", size: "4" },
					],
				}),
			).toEqual({
				bestBid: 0.47,
				bestBidShares: 20,
				bestAsk: 0.51,
				bestAskShares: 9,
			});
		});

		it("rejects missing, zero-size, or crossed books", () => {
			expect(
				parseTopFromRestBook({
					bids: [{ price: "0.48", size: "0" }],
					asks: [{ price: "0.52", size: "10" }],
				}),
			).toBeNull();
			expect(
				parseTopFromRestBook({
					bids: [{ price: "0.55", size: "10" }],
					asks: [{ price: "0.52", size: "10" }],
				}),
			).toBeNull();
			expect(
				parseTopFromRestBook({
					bids: [{ price: "0.48", size: "10" }],
					asks: [],
				}),
			).toBeNull();
		});
	});

	describe("createRewardsFactsFeed", () => {
		it("composes WS, generation-guarded REST fallback, metadata, and METAR floor", async () => {
			let pushBook:
				| ((update: {
						tokenId: string;
						book: {
							bestBid: number;
							bestBidShares: number;
							bestAsk: number;
							bestAskShares: number;
							observedAtMs: number;
						} | null;
						unavailableReason: string | null;
						tickSize: number | null;
						observedAtMs: number;
				  }) => void)
				| undefined;
			let resolveRest!: (value: {
				bestBid: number;
				bestBidShares: number;
				bestAsk: number;
				bestAskShares: number;
			}) => void;
			const restPromise = new Promise<{
				bestBid: number;
				bestBidShares: number;
				bestAsk: number;
				bestAskShares: number;
			}>((resolve) => {
				resolveRest = resolve;
			});
			const stopWeather = vi.fn();
			const unsubBooks = vi.fn();
			const clearIntervalFn = vi.fn();
			const weatherFloorPort: RewardsWeatherFloorPort = {
				register: (_spec, _onUpdate) => ({
					current: () => ({
						unit: "F",
						bracketMaxInclusive: 71,
						observedHigh: 72,
						observedAtMs: NOW,
					}),
					stop: stopWeather,
				}),
			};

			const feed = createRewardsFactsFeed({
				assignment: BASE_ASSIGNMENT,
				rewardsMeta: { maxSpreadCents: 4, minSizeShares: 5 },
				endDateMs: FUTURE_END,
				resolutionSource: "https://aviationweather.gov/data/metar/?ids=KLGA",
				groupItemTitle: "70-71°F",
				question: "NYC max temp 70-71°F",
				books: {
					subscribe: (_ids, cb) => {
						pushBook = cb;
						return unsubBooks;
					},
				},
				readRestBookTop: (tokenId) =>
					tokenId === "yes-1"
						? restPromise
						: Promise.resolve({
								bestBid: 0.48,
								bestBidShares: 12,
								bestAsk: 0.52,
								bestAskShares: 14,
							}),
				readMetadata: () =>
					Promise.resolve({
						tickSize: 0.01,
						acceptingOrders: true,
						minOrderShares: 5,
						minOrderUsdc: 1,
						observedAtMs: NOW,
					}),
				weatherFloorPort,
				parseWeatherSpec: () => ({
					icao: "KLGA",
					dayStartUtcMs: NOW - 3_600_000,
					dayEndUtcMs: FUTURE_END,
					unit: "F",
					bracketMaxInclusive: 71,
				}),
				now: () => NOW + 100,
				setInterval: (() => 1) as unknown as typeof globalThis.setInterval,
				clearInterval:
					clearIntervalFn as unknown as typeof globalThis.clearInterval,
			});

			// WS frame lands while REST for `yes-1` is in flight: REST must NOT overwrite it.
			pushBook?.({
				tokenId: "yes-1",
				book: {
					bestBid: 0.49,
					bestBidShares: 50,
					bestAsk: 0.51,
					bestAskShares: 60,
					observedAtMs: NOW + 50,
				},
				unavailableReason: null,
				tickSize: 0.01,
				observedAtMs: NOW + 50,
			});
			resolveRest({
				bestBid: 0.4,
				bestBidShares: 1,
				bestAsk: 0.6,
				bestAskShares: 1,
			});
			await feed.refresh();

			const facts = feed.current();
			expect(facts?.game).toBeNull();
			expect(facts?.rewards).toEqual({ maxSpreadCents: 4, minSizeShares: 5 });
			expect(facts?.endDateMs).toBe(FUTURE_END);
			expect(facts?.tokens[0]?.book?.bestBid).toBe(0.49);
			expect(facts?.tokens[0]?.book?.bestBidShares).toBe(50);
			expect(facts?.tokens[1]?.book?.bestBid).toBe(0.48);
			expect(facts?.tokens[1]?.book?.bestBidShares).toBe(12);
			expect(facts?.externalSignals?.weatherFloor).toEqual({
				unit: "F",
				bracketMaxInclusive: 71,
				observedHigh: 72,
			});

			feed.stop();
			expect(unsubBooks).toHaveBeenCalledOnce();
			expect(stopWeather).toHaveBeenCalledOnce();
			expect(clearIntervalFn).toHaveBeenCalledTimes(2);
		});

		it("wires expectsWeatherFloor (top-tail false, malformed METAR true) and forwards eventSumProb", () => {
			expect(
				expectsWeatherFloor({
					resolutionSource:
						"https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-28T08:00:00Z",
					groupItemTitle: "70-71°F",
					question: "Will NYC hit 70-71°F?",
				}),
			).toBe(true);
			expect(
				expectsWeatherFloor({
					resolutionSource:
						"https://www.aviationweather.gov/api/data/metar?ids=BAD&date=not-a-date",
					groupItemTitle: "70-71°F",
				}),
			).toBe(true);
			expect(
				expectsWeatherFloor({
					resolutionSource:
						"https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-28T08:00:00Z",
					groupItemTitle: "80°F or higher",
				}),
			).toBe(false);
			expect(
				expectsWeatherFloor({
					resolutionSource:
						"https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-28T08:00:00Z",
					groupItemTitle: "   ",
					question: "Will NYC be 80°F or higher?",
				}),
			).toBe(false);
			expect(
				expectsWeatherFloor({
					resolutionSource: "https://polymarket.com/event/calm-pool",
					groupItemTitle: "Yes",
				}),
			).toBe(false);
			expect(
				expectsWeatherFloor({
					resolutionSource:
						"http://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-28T08:00:00Z",
					groupItemTitle: "70-71°F",
				}),
			).toBe(false);

			const makeFeed = (opts: {
				resolutionSource?: string | null;
				groupItemTitle?: string | null;
				question?: string | null;
				eventSumProb?: number | null;
				eventSumProbObservedAtMs?: number | null;
				withChecker?: boolean;
				withSpec?: boolean;
			}) =>
				createRewardsFactsFeed({
					assignment: BASE_ASSIGNMENT,
					rewardsMeta: { maxSpreadCents: 4, minSizeShares: 5 },
					endDateMs: FUTURE_END,
					resolutionSource: opts.resolutionSource,
					groupItemTitle: opts.groupItemTitle,
					question: opts.question,
					...(opts.eventSumProb !== undefined
						? { eventSumProb: opts.eventSumProb }
						: {}),
					...(opts.eventSumProbObservedAtMs !== undefined
						? { eventSumProbObservedAtMs: opts.eventSumProbObservedAtMs }
						: {}),
					books: { subscribe: () => () => {} },
					readRestBookTop: () => Promise.resolve(null),
					readMetadata: () => Promise.resolve(null),
					...(opts.withChecker !== false ? { expectsWeatherFloor } : {}),
					...(opts.withSpec
						? {
								weatherFloorPort: {
									register: () => ({ current: () => null, stop: () => {} }),
								},
								parseWeatherSpec: () => ({
									icao: "KLGA",
									dayStartUtcMs: NOW - 3_600_000,
									dayEndUtcMs: FUTURE_END,
									unit: "F",
									bracketMaxInclusive: 71,
								}),
							}
						: {}),
					setInterval: (() => 1) as unknown as typeof globalThis.setInterval,
					clearInterval:
						(() => {}) as unknown as typeof globalThis.clearInterval,
				});

			const malformedFeed = makeFeed({
				resolutionSource:
					"https://aviationweather.gov/api/data/metar?ids=INVALID&date=bad",
				groupItemTitle: "70-71°F",
				eventSumProb: 1.02,
				eventSumProbObservedAtMs: NOW - 500,
			});
			expect(malformedFeed.current()?.externalSignals).toEqual({
				weatherFloor: null,
				weatherObservedAtMs: null,
				weatherStationExpected: true,
				eventSumProb: 1.02,
				eventSumProbObservedAtMs: NOW - 500,
			});
			malformedFeed.stop();

			const topTailFeed = makeFeed({
				resolutionSource:
					"https://aviationweather.gov/api/data/metar?ids=KLGA&date=2026-12-28T08:00:00Z",
				groupItemTitle: "80°F or higher",
			});
			expect(topTailFeed.current()?.externalSignals).toEqual({
				weatherFloor: null,
				weatherObservedAtMs: null,
			});
			topTailFeed.stop();

			const fallbackSpecFeed = makeFeed({
				withChecker: false,
				withSpec: true,
			});
			expect(fallbackSpecFeed.current()?.externalSignals).toEqual({
				weatherFloor: null,
				weatherObservedAtMs: null,
				weatherStationExpected: true,
			});
			fallbackSpecFeed.stop();
		});

		it("strips eventSumProb fields from facts.rewards, refreshes monotonically, clears on null, keeps on error, and avoids jitter wakes", async () => {
			let nextPoll: Promise<{
				eventSumProb: number | null;
				observedAtMs: number;
			} | null> = Promise.resolve({
				eventSumProb: 1.005,
				observedAtMs: NOW + 1_000,
			});
			const readEventSumProb = vi.fn(() => nextPoll);
			const clearIntervalFn = vi.fn();
			const wakes: number[] = [];

			const feed = createRewardsFactsFeed({
				assignment: BASE_ASSIGNMENT,
				rewardsMeta: {
					maxSpreadCents: 4,
					minSizeShares: 5,
					eventSumProb: 1.005,
					eventSumProbObservedAtMs: NOW,
				},
				eventSumProb: 1.005,
				eventSumProbObservedAtMs: NOW,
				readEventSumProb,
				eventSumProbRefreshMs: 20_000,
				endDateMs: FUTURE_END,
				books: { subscribe: () => () => {} },
				readRestBookTop: () => Promise.resolve(null),
				readMetadata: () => Promise.resolve(null),
				setInterval: (() => 1) as unknown as typeof globalThis.setInterval,
				clearInterval:
					clearIntervalFn as unknown as typeof globalThis.clearInterval,
			});
			feed.subscribe((at) => wakes.push(at));

			// facts.rewards MUST stay free of eventSumProb / eventSumProbObservedAtMs.
			expect(feed.current()?.rewards).toEqual({
				maxSpreadCents: 4,
				minSizeShares: 5,
			});

			// Sub-1e-9 jitter does NOT emit a wake.
			await feed.refresh();
			expect(wakes).toEqual([]);
			expect(feed.current()?.externalSignals?.eventSumProbObservedAtMs).toBe(
				NOW + 1_000,
			);

			// Out-of-order older timestamp is ignored (monotonic guard).
			nextPoll = Promise.resolve({
				eventSumProb: 1.09,
				observedAtMs: NOW + 500,
			});
			await feed.refresh();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.005);
			expect(wakes).toEqual([]);

			// Material change updates state and wakes subscribers.
			nextPoll = Promise.resolve({
				eventSumProb: 1.06,
				observedAtMs: NOW + 2_000,
			});
			await feed.refresh();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.06);
			expect(wakes).toEqual([NOW + 2_000]);

			// Transport/schema failure (null or reject) preserves last good reading.
			nextPoll = Promise.resolve(null);
			await feed.refresh();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.06);
			nextPoll = Promise.reject(new Error("gamma_down"));
			await feed.refresh();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.06);
			expect(wakes).toEqual([NOW + 2_000]);

			// Successful Gamma response with { eventSumProb: null } clears value.
			nextPoll = Promise.resolve({
				eventSumProb: null,
				observedAtMs: NOW + 3_000,
			});
			await feed.refresh();
			expect(feed.current()?.externalSignals?.eventSumProb).toBeNull();
			expect(feed.current()?.externalSignals?.eventSumProbObservedAtMs).toBe(
				NOW + 3_000,
			);
			expect(wakes).toEqual([NOW + 2_000, NOW + 3_000]);

			feed.stop();
			expect(clearIntervalFn).toHaveBeenCalledTimes(3);
		});
	});

	describe("evaluateCandidateObservation & evaluateInitialBatchDispatch (rewardsEntry)", () => {
		it("handles always_open_until_expiry cleanly without gameObservation", () => {
			const market = makeRewardsMarket();
			expect(
				evaluateCandidateObservation({
					conditionId: "cond-1",
					candidate: {
						eventId: "nyc-high-temp",
						eventSlug: "nyc-high-temp",
						requiresLivePeriod: false,
						startMs: NOW,
						endMs: FUTURE_END,
						ready: false,
						tokens: [...TOKENS],
					},
					market,
					observedAtMs: NOW,
					previousReadMs: null,
					gameGapLimitMs: 20_000,
					factsFailure: null,
					entryPhase: "always_open_until_expiry",
				}),
			).toEqual({ lifecycle: "ready_to_enter" });

			expect(
				evaluateCandidateObservation({
					conditionId: "cond-1",
					candidate: {
						eventId: "nyc-high-temp",
						eventSlug: "nyc-high-temp",
						requiresLivePeriod: false,
						startMs: NOW,
						endMs: FUTURE_END,
						ready: false,
						tokens: [...TOKENS],
					},
					market,
					observedAtMs: NOW,
					previousReadMs: null,
					gameGapLimitMs: 20_000,
					factsFailure: { reason: "book_missing" },
					entryPhase: "always_open_until_expiry",
				}),
			).toEqual({ lifecycle: "delayed_start_grace" });

			expect(
				evaluateInitialBatchDispatch({
					structuralValid: true,
					runtimeActive: true,
					windowOpen: true,
					metadataStale: false,
					conditionId: "cond-1",
					candidate: {
						eventId: "nyc-high-temp",
						eventSlug: "nyc-high-temp",
						requiresLivePeriod: false,
						startMs: NOW,
						tokens: [...TOKENS],
					},
					gameObservation: undefined,
					previousReadMs: null,
					previousSequence: null,
					gameGapLimitMs: 20_000,
					observedAtMs: NOW,
					factsFailure: null,
					rewardsEntry: true,
					endMs: FUTURE_END,
					marketEnded: false,
					acceptingOrders: true,
				}),
			).toEqual({ allowed: true, structuralValid: true });

			expect(
				evaluateInitialBatchDispatch({
					structuralValid: true,
					runtimeActive: false,
					controlStale: true,
					windowOpen: true,
					metadataStale: false,
					conditionId: "cond-1",
					candidate: {
						eventId: "nyc-high-temp",
						eventSlug: "nyc-high-temp",
						requiresLivePeriod: false,
						startMs: NOW,
						tokens: [...TOKENS],
					},
					gameObservation: undefined,
					previousReadMs: null,
					previousSequence: null,
					gameGapLimitMs: 20_000,
					observedAtMs: NOW,
					factsFailure: null,
					rewardsEntry: true,
					endMs: FUTURE_END,
					marketEnded: false,
					acceptingOrders: true,
				}),
			).toEqual({
				allowed: false,
				structuralValid: true,
				wait: true,
				reason: "control_stale",
			});

			expect(
				evaluateInitialBatchDispatch({
					structuralValid: true,
					runtimeActive: true,
					windowOpen: true,
					metadataStale: false,
					conditionId: "cond-1",
					candidate: {
						eventId: "nyc-high-temp",
						eventSlug: "nyc-high-temp",
						requiresLivePeriod: false,
						startMs: NOW,
						tokens: [...TOKENS],
					},
					gameObservation: undefined,
					previousReadMs: null,
					previousSequence: null,
					gameGapLimitMs: 20_000,
					observedAtMs: FUTURE_END,
					factsFailure: null,
					rewardsEntry: true,
					endMs: FUTURE_END,
					marketEnded: false,
					acceptingOrders: true,
				}),
			).toEqual({
				allowed: false,
				structuralValid: false,
				reason: "market_closed",
			});
		});
	});

	describe("assignment-guards/reader", () => {
		it("forwards include_rewards_maker_open only when opted in", async () => {
			const exposureWindows = vi
				.fn()
				.mockResolvedValue({ night: [], total: [] });
			const reader = createAssignmentRiskReader({
				limits: {
					startMs: NOW - 10_000,
					nightLossStopUsd: 50,
					lossBudgetUsd: 100,
					maxOpenCostUsd: 200,
				},
				algorithmId: "poly.market-maker.two-sided",
				includeRewardsMakerOpen: true,
				exposureWindows,
				readMarks: async () => [],
				now: () => NOW,
			});
			await reader();
			expect(exposureWindows).toHaveBeenCalledWith(
				expect.objectContaining({ include_rewards_maker_open: true }),
			);
		});
	});

	describe("startMarketMakerLane rewards lifecycle", () => {
		it("admits non-sports weather market, enforces event cap 1, fails closed on excluded read error, and restores safely", async () => {
			const started: Array<{
				assignment: MarketMakerAssignment;
				facts: MarketMakerMarketFacts | null;
			}> = [];
			const listeners = new Map<string, (at: number) => void>();
			let excluded = new Set<string>();
			const markets = [
				makeRewardsMarket({ conditionId: "cond-1", eventSlug: "nyc-temp" }),
				makeRewardsMarket({ conditionId: "cond-2", eventSlug: "nyc-temp" }),
				makeRewardsMarket({ conditionId: "cond-3", eventSlug: "la-temp" }),
			];

			const lane = startMarketMakerLane({
				lane: {
					lane: "candidate-a:r99",
					billingAccountId: "acct-1",
					createdByUserId: "user-1",
					venue: "paper",
					market: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v3",
						scoringSlotCapUsd: 50,
					},
					config: REWARDS_CONFIG,
					maxMarkets: 2,
				},
				listGameMarkets: async () => [],
				listUniverse: async () => ({
					markets,
					truncatedByType: {},
					pageCapRows: null,
				}),
				readConditionTokens: async () => [...TOKENS],
				readExcludedConditions: async () => excluded,
				createFeed: (assignment, market) => ({
					current: () =>
						market
							? {
									...makeValidFacts(assignment.conditionId, NOW),
									rewards: market.rewardsMeta ?? undefined,
								}
							: null,
					subscribe: (onChange) => {
						listeners.set(assignment.conditionId, onChange);
						return () => listeners.delete(assignment.conditionId);
					},
					bookQuality: () => ({ "yes-1": null, "no-1": null }),
					refresh: async () => {
						listeners.get(assignment.conditionId)?.(NOW);
					},
					stop: () => {},
				}),
				captureExecution: () => () => true,
				startJob: (assignment, facts) => {
					started.push({ assignment, facts: facts.current() });
					return {
						stop: async () => {},
						holdings: () => ({
							openOrders: 0,
							shares: 0,
							exposureKnown: true,
							latestDecisionRefused: false,
						}),
					};
				},
				logger: noopLogger,
				now: () => NOW,
				monotonicNow: () => 0,
				selectEveryMs: 60_000,
			});

			await lane.recoveryReady;
			excluded = new Set(["cond-3"]);
			await lane.setExecution(true);
			await vi.waitFor(() => expect(started.length).toBe(1));
			expect(started[0]?.assignment.conditionId).toBe("cond-1");
			expect(started[0]?.facts?.rewards).toEqual({
				maxSpreadCents: 4,
				minSizeShares: 5,
			});

			// Excluded read failure fails closed on admission without throwing.
			const failClosedStarted: string[] = [];
			const failClosedLane = startMarketMakerLane({
				lane: {
					lane: "candidate-a:r99-fail-closed",
					billingAccountId: "acct-1",
					createdByUserId: "user-1",
					venue: "paper",
					market: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v3",
						scoringSlotCapUsd: 50,
					},
					config: REWARDS_CONFIG,
					maxMarkets: 2,
				},
				listGameMarkets: async () => [],
				listUniverse: async () => ({
					markets,
					truncatedByType: {},
					pageCapRows: null,
				}),
				readConditionTokens: async () => [...TOKENS],
				readExcludedConditions: async () => {
					throw new Error("db_down");
				},
				createFeed: (assignment, market) => ({
					current: () =>
						market ? makeValidFacts(assignment.conditionId, NOW) : null,
					subscribe: () => () => {},
					bookQuality: () => ({ "yes-1": null, "no-1": null }),
					refresh: async () => {},
					stop: () => {},
				}),
				captureExecution: () => () => true,
				startJob: (assignment) => {
					failClosedStarted.push(assignment.conditionId);
					return { stop: async () => {} };
				},
				logger: noopLogger,
				now: () => NOW,
				monotonicNow: () => 0,
				selectEveryMs: 60_000,
			});
			await failClosedLane.recoveryReady;
			await failClosedLane.setExecution(true);
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(failClosedStarted).toEqual([]);
			await failClosedLane.stop();

			await lane.stop();

			// Restore seam: unhydrated active IDs remain visible to recoveryMarkets().
			const activeEntry: MakerEntry = {
				conditionId: "cond-active-unhydrated",
				revision: 1,
				phase: "active",
				eventId: "chi-temp",
				eventSlug: "chi-temp",
				sport: "rewards",
				requiresLivePeriod: false,
				startMs: NOW - 1_000,
				endMs: FUTURE_END,
				tokens: [...TOKENS],
				armedAtMs: NOW - 1_000,
				enteredAtMs: NOW - 500,
				expiresAtMs: FUTURE_END + 60_000,
			};
			const hydratedEntry: MakerEntry = {
				...activeEntry,
				conditionId: "cond-1",
				eventId: "nyc-temp",
				eventSlug: "nyc-temp",
			};
			const createFeedSpy = vi.fn(
				(
					assignment: MarketMakerAssignment,
					market?: MarketMakerGameMarket,
				) => ({
					current: () =>
						market ? makeValidFacts(assignment.conditionId, NOW) : null,
					subscribe: () => () => {},
					bookQuality: () => ({ "yes-1": null, "no-1": null }),
					refresh: async () => {},
					stop: () => {},
				}),
			);
			const restoredLane = startMarketMakerLane({
				lane: {
					lane: "candidate-a:r100",
					billingAccountId: "acct-1",
					createdByUserId: "user-1",
					venue: "paper",
					market: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v3",
						scoringSlotCapUsd: 50,
					},
					config: REWARDS_CONFIG,
					maxMarkets: 2,
				},
				restoreEntries: [activeEntry, hydratedEntry],
				rehydrateRewardsMarket: async (id) =>
					id === "cond-1" ? makeRewardsMarket({ conditionId: "cond-1" }) : null,
				listGameMarkets: async () => [],
				readConditionTokens: async () => [...TOKENS],
				createFeed: createFeedSpy,
				captureExecution: () => () => true,
				startJob: () => ({ stop: async () => {} }),
				logger: noopLogger,
				now: () => NOW,
				monotonicNow: () => 0,
				selectEveryMs: 60_000,
			});

			await restoredLane.recoveryReady;
			expect(createFeedSpy).toHaveBeenCalledWith(
				expect.objectContaining({ conditionId: "cond-1" }),
				expect.objectContaining({
					conditionId: "cond-1",
					rewardsMeta: { maxSpreadCents: 4, minSizeShares: 5 },
				}),
			);
			const recovery = restoredLane.recoveryMarkets();
			expect(recovery.has("cond-active-unhydrated")).toBe(true);
			expect(recovery.has("cond-1")).toBe(true);
			await restoredLane.stop();
		});

		it("waits on unloaded metadata === null instead of discarding, then enters once metadata resolves, and still drops explicit acceptingOrders: false (wia-d3df373b)", async () => {
			let clock = NOW;
			const raceStarted: string[] = [];
			const listeners = new Map<string, (at: number) => void>();
			let factsState: MarketMakerMarketFacts | null = {
				...makeValidFacts("cond-race", NOW),
				tokens: TOKENS.map((t) => ({
					tokenId: t.tokenId,
					outcome: t.outcome,
					book: {
						bestBid: 0.48,
						bestBidShares: 25,
						bestAsk: 0.52,
						bestAskShares: 30,
						observedAtMs: NOW,
					},
					metadata: null,
				})),
			};
			const raceLane = startMarketMakerLane({
				lane: {
					lane: "candidate-a:r101-meta-race",
					billingAccountId: "acct-1",
					createdByUserId: "user-1",
					venue: "paper",
					market: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v3",
						scoringSlotCapUsd: 50,
					},
					config: REWARDS_CONFIG,
					maxMarkets: 2,
				},
				listGameMarkets: async () => [],
				listUniverse: async () => ({
					markets: [makeRewardsMarket({ conditionId: "cond-race" })],
					truncatedByType: {},
					pageCapRows: null,
				}),
				readConditionTokens: async () => [...TOKENS],
				createFeed: (assignment) => ({
					current: () => factsState,
					subscribe: (onChange) => {
						listeners.set(assignment.conditionId, onChange);
						return () => listeners.delete(assignment.conditionId);
					},
					bookQuality: () => ({ "yes-1": null, "no-1": null }),
					refresh: async () => {
						listeners.get(assignment.conditionId)?.(clock);
					},
					stop: () => {},
				}),
				captureExecution: () => () => true,
				startJob: (assignment) => {
					raceStarted.push(assignment.conditionId);
					return { stop: async () => {} };
				},
				logger: noopLogger,
				now: () => clock,
				monotonicNow: () => 0,
				selectEveryMs: 60_000,
			});

			await raceLane.recoveryReady;
			await raceLane.setExecution(true);
			await new Promise((resolve) => setTimeout(resolve, 25));
			// Metadata still null: must NOT discard and must NOT enter yet.
			expect(raceStarted).toEqual([]);

			// One token resolves metadata=true, second still null -> still waits.
			clock = NOW + 10;
			const partialFacts = makeValidFacts("cond-race", clock);
			factsState = {
				...partialFacts,
				tokens: partialFacts.tokens.map((t, idx) =>
					idx === 1 ? { ...t, metadata: null } : t,
				),
			};
			listeners.get("cond-race")?.(clock);
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(raceStarted).toEqual([]);

			// Both tokens resolve metadata acceptingOrders: true -> enters cleanly!
			clock = NOW + 20;
			factsState = makeValidFacts("cond-race", clock);
			listeners.get("cond-race")?.(clock);
			await vi.waitFor(() => expect(raceStarted).toEqual(["cond-race"]));
			await raceLane.stop();

			// Explicit acceptingOrders: false must still drop immediately.
			const closedStarted: string[] = [];
			const closedListeners = new Map<string, (at: number) => void>();
			const closedLane = startMarketMakerLane({
				lane: {
					lane: "candidate-a:r102-explicit-false",
					billingAccountId: "acct-1",
					createdByUserId: "user-1",
					venue: "paper",
					market: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v3",
						scoringSlotCapUsd: 50,
					},
					config: REWARDS_CONFIG,
					maxMarkets: 2,
				},
				listGameMarkets: async () => [],
				listUniverse: async () => ({
					markets: [makeRewardsMarket({ conditionId: "cond-closed" })],
					truncatedByType: {},
					pageCapRows: null,
				}),
				readConditionTokens: async () => [...TOKENS],
				createFeed: (assignment) => ({
					current: () => ({
						...makeValidFacts(assignment.conditionId, NOW),
						tokens: makeValidFacts(assignment.conditionId, NOW).tokens.map(
							(t, idx) =>
								idx === 1 && t.metadata
									? {
											...t,
											metadata: { ...t.metadata, acceptingOrders: false },
										}
									: t,
						),
					}),
					subscribe: (onChange) => {
						closedListeners.set(assignment.conditionId, onChange);
						return () => closedListeners.delete(assignment.conditionId);
					},
					bookQuality: () => ({ "yes-1": null, "no-1": null }),
					refresh: async () => {
						closedListeners.get(assignment.conditionId)?.(NOW);
					},
					stop: () => {},
				}),
				captureExecution: () => () => true,
				startJob: (assignment) => {
					closedStarted.push(assignment.conditionId);
					return { stop: async () => {} };
				},
				logger: noopLogger,
				now: () => NOW,
				monotonicNow: () => 0,
				selectEveryMs: 60_000,
			});
			await closedLane.recoveryReady;
			await closedLane.setExecution(true);
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(closedStarted).toEqual([]);
			await closedLane.stop();
		});
	});

	describe("task.1791071401 weather-agnostic sports exclusion and live eventSumProb feed", () => {
		it("detects sports markets regardless of weather tokens or mislabeled isSports: false", () => {
			const base: MarketMakerGameMarket = makeRewardsMarket();
			expect(isSportsRewardsMarket(base)).toBe(false);

			const sportsSamples: Array<Partial<MarketMakerGameMarket>> = [
				{ sportTag: "nba" },
				{ sportsMarketType: "moneyline" },
				{
					state: {
						period: "Q1",
						ended: false,
						startedAt: new Date(NOW).toISOString(),
					},
				},
				{ isSports: true },
				{ eventSlug: "nba-lal-bos-2026-12-28" },
				{ eventSlug: "epl-ars-che-2026-12-28" },
				{ eventSlug: "uae1-sha-ain-2026-12-28" },
				{ eventSlug: "grc-oly-pao-2026-12-28" },
				{ eventSlug: "isp-juv-int-2026-12-28" },
				{ eventSlug: "aze1-qar-nef-2026-12-28" },
				{ eventSlug: "bel1-bru-and-2026-12-28" },
				{ eventSlug: "itsb-pal-bar-2026-12-28" },
				{ marketSlug: "kxnba-26dec28-lal-bos" },
				{
					eventSlug: "nba-rain-delay",
					question: "Will it rain during the NYC temperature NBA game?",
					isSports: false,
				},
				{
					eventSlug: "weather-check",
					question: "Will it rain during the Super Bowl?",
					isSports: false,
				},
			];
			for (const patch of sportsSamples) {
				expect(isSportsRewardsMarket({ ...base, ...patch })).toBe(true);
			}
		});

		it("excludes sports in evaluateCandidateObservation, evaluateInitialBatchDispatch, and lane prepare/restore", async () => {
			const sportsMarket = makeRewardsMarket({
				conditionId: "cond-sports",
				eventSlug: "nba-lal-bos-2026-12-28",
				question: "Will Lakers beat Celtics?",
				isSports: false,
			});
			expect(
				evaluateCandidateObservation({
					conditionId: "cond-sports",
					candidate: {
						eventId: "nba-lal-bos-2026-12-28",
						eventSlug: "nba-lal-bos-2026-12-28",
						requiresLivePeriod: false,
						startMs: NOW,
						endMs: FUTURE_END,
						ready: false,
						tokens: [...TOKENS],
					},
					market: sportsMarket,
					observedAtMs: NOW,
					previousReadMs: null,
					gameGapLimitMs: 20_000,
					factsFailure: null,
					entryPhase: "always_open_until_expiry",
				}),
			).toEqual({
				lifecycle: "dropped",
				reason: "sports_excluded",
			});

			expect(
				evaluateInitialBatchDispatch({
					structuralValid: true,
					runtimeActive: true,
					windowOpen: true,
					metadataStale: false,
					conditionId: "cond-sports",
					candidate: {
						eventId: "nba-lal-bos-2026-12-28",
						eventSlug: "nba-lal-bos-2026-12-28",
						requiresLivePeriod: false,
						startMs: NOW,
						tokens: [...TOKENS],
					},
					gameObservation: undefined,
					previousReadMs: null,
					previousSequence: null,
					gameGapLimitMs: 20_000,
					observedAtMs: NOW,
					factsFailure: null,
					rewardsEntry: true,
					isSports: true,
					endMs: FUTURE_END,
					marketEnded: false,
					acceptingOrders: true,
				}),
			).toEqual({
				allowed: false,
				structuralValid: false,
				reason: "sports_excluded",
			});

			// Also enforces excludeSports without rewardsEntry: true.
			expect(
				evaluateInitialBatchDispatch({
					structuralValid: true,
					runtimeActive: true,
					windowOpen: true,
					metadataStale: false,
					conditionId: "cond-sports",
					candidate: {
						eventId: "nba-lal-bos-2026-12-28",
						eventSlug: "nba-lal-bos-2026-12-28",
						requiresLivePeriod: false,
						startMs: NOW,
						tokens: [...TOKENS],
					},
					gameObservation: undefined,
					previousReadMs: null,
					previousSequence: null,
					gameGapLimitMs: 20_000,
					observedAtMs: NOW,
					factsFailure: null,
					excludeSports: true,
					isSports: true,
				}),
			).toEqual({
				allowed: false,
				structuralValid: false,
				reason: "sports_excluded",
			});

			// Gamma fallback normalization strips synthetic slug-prefix sportTag and generic
			// nested-event state on weather markets while preserving genuine sports signals and ended->closed.
			const weatherGammaRow = {
				...makeRewardsMarket({
					conditionId: "cond-weather-gamma",
					eventSlug: "highest-temperature-in-paris-on-december-28-2026",
					marketSlug: "highest-temperature-in-paris-on-december-28-2026-10c",
					sportTag: "highest",
					question: null,
					state: {
						teams: [],
						period: null,
						ended: false,
						score: null,
						startedAt: new Date(NOW).toISOString(),
						finishedAt: null,
						sport: "highest",
					},
				}),
				marketTitle: "Highest temperature in Paris 10°C?",
				eventTitle: "Paris weather",
			};
			const normalizedWeather = toRewardsFallbackMarket(weatherGammaRow);
			expect(normalizedWeather.sportTag).toBeNull();
			expect(normalizedWeather.state).toBeNull();
			expect(normalizedWeather.question).toBe(
				"Highest temperature in Paris 10°C?",
			);
			expect(normalizedWeather.rewardsMeta).toBeNull();
			expect(isSportsRewardsMarket(normalizedWeather)).toBe(false);

			const endedWeather = toRewardsFallbackMarket({
				...weatherGammaRow,
				state: { ...weatherGammaRow.state, ended: true },
			});
			expect(endedWeather.closed).toBe(true);
			expect(isSportsRewardsMarket(endedWeather)).toBe(false);

			expect(
				isSportsRewardsMarket(
					toRewardsFallbackMarket({
						...weatherGammaRow,
						eventSlug: "neutral-event",
						sportTag: "nba",
					}),
				),
			).toBe(true);
			expect(
				isSportsRewardsMarket(
					toRewardsFallbackMarket({
						...weatherGammaRow,
						eventSlug: "neutral-event",
						sportTag: "neutral",
						state: { ...weatherGammaRow.state, period: "Q2" },
					}),
				),
			).toBe(true);
			expect(
				isSportsRewardsMarket(
					toRewardsFallbackMarket({
						...weatherGammaRow,
						eventSlug: "neutral-event",
						sportTag: "neutral",
						sportsMarketType: "moneyline",
					}),
				),
			).toBe(true);

			// Lane prepare + restore with rewardsBand active and entryPhase omitted.
			const startedIds: string[] = [];
			const infoLogs: Array<Record<string, unknown>> = [];
			const capturingLogger = {
				...noopLogger,
				info: (obj: Record<string, unknown>) => {
					infoLogs.push(obj);
				},
				child: () => capturingLogger,
			};
			const listeners = new Map<string, (at: number) => void>();
			const legacySportsEntry: MakerEntry = {
				conditionId: "cond-legacy-sports",
				revision: 1,
				phase: "active",
				eventId: "epl-ars-che-2026-12-28",
				eventSlug: "epl-ars-che-2026-12-28",
				sport: "rewards",
				requiresLivePeriod: false,
				startMs: NOW - 1_000,
				endMs: FUTURE_END,
				tokens: [...TOKENS],
				armedAtMs: NOW - 1_000,
				enteredAtMs: NOW - 500,
				expiresAtMs: FUTURE_END + 60_000,
			};
			const postRehydrateSportsEntry: MakerEntry = {
				...legacySportsEntry,
				conditionId: "cond-rehydrate-sports",
				eventId: "neutral-event-id",
				eventSlug: "neutral-event-slug",
			};
			const weatherFallbackEntry: MakerEntry = {
				...legacySportsEntry,
				conditionId: "cond-weather-gamma",
				eventId: "highest-temperature-in-paris-on-december-28-2026",
				eventSlug: "highest-temperature-in-paris-on-december-28-2026",
			};
			const rehydrateSpy = vi.fn(async (id: string) =>
				id === "cond-rehydrate-sports"
					? makeRewardsMarket({
							conditionId: "cond-rehydrate-sports",
							eventSlug: "neutral-event-slug",
							sportsMarketType: "moneyline",
							rewardsMeta: null,
						})
					: id === "cond-weather-gamma"
						? normalizedWeather
						: null,
			);
			// (a) Restore seam with rewardsBand active and entryPhase omitted:
			// both pre-rehydrate and post-rehydrate sports entries drop as sports_excluded
			// while staying visible in recoveryMarkets() for orphan cancel sweeps,
			// and weather Gamma fallback defers as rewards_metadata_unavailable (never sports_excluded).
			const configWithoutEntryPhase: MarketMakerEntryConfig = {
				...REWARDS_CONFIG,
				entryPhase: undefined,
			};
			const restoreOnlyLane = startMarketMakerLane({
				lane: {
					lane: "candidate-a:r103-sports-restore",
					billingAccountId: "acct-1",
					createdByUserId: "user-1",
					venue: "paper",
					market: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v3",
						scoringSlotCapUsd: 50,
					},
					config: configWithoutEntryPhase,
					maxMarkets: 2,
				},
				restoreEntries: [
					legacySportsEntry,
					postRehydrateSportsEntry,
					weatherFallbackEntry,
				],
				rehydrateRewardsMarket: rehydrateSpy,
				listGameMarkets: async () => [],
				listUniverse: async () => ({
					markets: [sportsMarket],
					truncatedByType: {},
					pageCapRows: null,
				}),
				readConditionTokens: async () => [...TOKENS],
				createFeed: (assignment) => ({
					current: () => makeValidFacts(assignment.conditionId, NOW),
					subscribe: () => () => {},
					bookQuality: () => ({ "yes-1": null, "no-1": null }),
					refresh: async () => {},
					stop: () => {},
				}),
				captureExecution: () => () => true,
				startJob: (assignment) => {
					startedIds.push(assignment.conditionId);
					return { stop: async () => {} };
				},
				logger: capturingLogger,
				now: () => NOW,
				monotonicNow: () => 0,
				selectEveryMs: 60_000,
			});

			await restoreOnlyLane.recoveryReady;
			// Pre-rehydrate sports entry never calls rehydrateRewardsMarket; post-rehydrate and weather fallback call it once each.
			expect(rehydrateSpy).toHaveBeenCalledTimes(2);
			expect(rehydrateSpy).toHaveBeenCalledWith("cond-rehydrate-sports");
			expect(rehydrateSpy).toHaveBeenCalledWith("cond-weather-gamma");
			const droppedIds = infoLogs
				.filter(
					(l) =>
						l.phase === "entry_recovery_dropped" &&
						l.reason === "sports_excluded",
				)
				.map((l) => l.condition_id);
			expect(droppedIds).toEqual([
				"cond-legacy-sports",
				"cond-rehydrate-sports",
			]);
			expect(restoreOnlyLane.recoveryMarkets().has("cond-legacy-sports")).toBe(
				true,
			);
			expect(
				restoreOnlyLane.recoveryMarkets().has("cond-rehydrate-sports"),
			).toBe(true);
			expect(restoreOnlyLane.recoveryMarkets().has("cond-weather-gamma")).toBe(
				true,
			);
			await restoreOnlyLane.stop();

			// (b) Prepare seam with always_open_until_expiry: sportsMarket excluded,
			// legitimate weather market enters cleanly.
			const lane = startMarketMakerLane({
				lane: {
					lane: "candidate-a:r103-sports-prepare",
					billingAccountId: "acct-1",
					createdByUserId: "user-1",
					venue: "paper",
					market: {
						kind: "rewards_ranked_universe",
						version: "rewards-ranker/v3",
						scoringSlotCapUsd: 50,
					},
					config: REWARDS_CONFIG,
					maxMarkets: 2,
				},
				listGameMarkets: async () => [],
				listUniverse: async () => ({
					markets: [
						sportsMarket,
						makeRewardsMarket({
							conditionId: "cond-weather-ok",
							eventSlug: "nyc-temp",
						}),
					],
					truncatedByType: {},
					pageCapRows: null,
				}),
				readConditionTokens: async () => [...TOKENS],
				createFeed: (assignment) => ({
					current: () => makeValidFacts(assignment.conditionId, NOW),
					subscribe: (onChange) => {
						listeners.set(assignment.conditionId, onChange);
						return () => listeners.delete(assignment.conditionId);
					},
					bookQuality: () => ({ "yes-1": null, "no-1": null }),
					refresh: async () => {
						listeners.get(assignment.conditionId)?.(NOW);
					},
					stop: () => {},
				}),
				captureExecution: () => () => true,
				startJob: (assignment) => {
					startedIds.push(assignment.conditionId);
					return { stop: async () => {} };
				},
				logger: noopLogger,
				now: () => NOW,
				monotonicNow: () => 0,
				selectEveryMs: 60_000,
			});

			await lane.recoveryReady;
			await lane.setExecution(true);
			await vi.waitFor(() => expect(startedIds).toEqual(["cond-weather-ok"]));
			await lane.stop();
		});

		it("wires live readEventSumProb with seed replacement, ordering guard, 3rd timer, and error safety", async () => {
			const timerCallbacks: Array<() => void> = [];
			const clearIntervalFn = vi.fn();
			const onUpdate = vi.fn();
			const pendingResolvers: Array<
				(res: RewardsEventSumProbReading | null) => void
			> = [];
			let nextBehavior:
				| (() => Promise<RewardsEventSumProbReading | null>)
				| undefined;
			const readEventSumProb = vi.fn(() => {
				if (nextBehavior) return nextBehavior();
				return new Promise<RewardsEventSumProbReading | null>((resolve) => {
					pendingResolvers.push(resolve);
				});
			});

			const feed = createRewardsFactsFeed({
				assignment: BASE_ASSIGNMENT,
				rewardsMeta: { maxSpreadCents: 4, minSizeShares: 5 },
				endDateMs: FUTURE_END,
				eventSlug: "nyc-high-temp",
				eventSumProb: 1.0,
				eventSumProbObservedAtMs: NOW + 500,
				readEventSumProb,
				books: { subscribe: () => () => {} },
				readRestBookTop: () => Promise.resolve(null),
				readMetadata: () => Promise.resolve(null),
				now: () => NOW,
				setInterval: ((cb: () => void) => {
					timerCallbacks.push(cb);
					return timerCallbacks.length;
				}) as unknown as typeof globalThis.setInterval,
				clearInterval:
					clearIntervalFn as unknown as typeof globalThis.clearInterval,
			});
			feed.subscribe(onUpdate);
			expect(timerCallbacks).toHaveLength(3);

			// First live read replaces static init seed even if observedAtMs < init timestamp.
			const refresh1 = feed.refresh();
			pendingResolvers.shift()?.({
				eventSumProb: 1.06,
				observedAtMs: NOW + 100,
			});
			await refresh1;
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.06);
			expect(feed.current()?.externalSignals?.eventSumProbObservedAtMs).toBe(
				NOW + 100,
			);
			expect(onUpdate).toHaveBeenCalledWith(NOW + 100);

			// Feed live output into planRewardsOverlay / staleOwnedRewardsBids: 1.06 > 1.03 triggers shield.
			const shieldCfg = {
				...REWARDS_CONFIG,
				rewardsBand: {
					...REWARDS_CONFIG.rewardsBand,
					maxEventSumProb: 1.03,
				},
			};
			const overroundFacts = feed.current();
			if (!overroundFacts) throw new Error("missing facts");
			const overroundInput = {
				nowMs: NOW + 200,
				conditionId: "cond-1",
				tokens: TOKENS.map((t) => ({
					tokenId: t.tokenId,
					outcome: t.outcome,
					book: {
						bestBid: 0.44,
						bestAsk: 0.56,
						bestBidShares: 50,
						bestAskShares: 50,
						observedAtMs: NOW + 100,
					},
					metadata: {
						tickSize: 0.01,
						minOrderShares: 5,
						minOrderUsdc: 1,
						feeRateBps: 0,
						negRisk: false,
						acceptingOrders: true,
						observedAtMs: NOW + 100,
					},
				})),
				game: null,
				account: {
					holdings: [
						{
							tokenId: "yes-1",
							shares: 10,
							costUsdc: 5,
							lots: [{ shares: 10, costUsdc: 5 }],
						},
					],
					foreignExposure: [],
					observedAtMs: NOW + 100,
				},
				ownOrders: [
					{
						orderId: "open-yes",
						tokenId: "yes-1",
						level: 1,
						limitPrice: 0.44,
						shares: 10,
					},
					{
						orderId: "hedge-no",
						tokenId: "no-1",
						level: 1,
						limitPrice: 0.44,
						shares: 10,
					},
				],
				rewards: overroundFacts.rewards,
				endDateMs: overroundFacts.endDateMs,
				externalSignals: overroundFacts.externalSignals,
			};
			expect(
				staleOwnedRewardsBids(overroundInput, shieldCfg as never).map(
					(c) => c.orderId,
				),
			).toEqual(["open-yes"]);

			// Out-of-order / older live response after a newer one is ignored.
			nextBehavior = undefined;
			const eventSumProbTimer = timerCallbacks[2];
			if (!eventSumProbTimer) throw new Error("missing eventSumProbTimer");
			eventSumProbTimer();
			eventSumProbTimer();
			const olderReq = pendingResolvers.shift();
			const newerReq = pendingResolvers.shift();
			newerReq?.({ eventSumProb: 1.01, observedAtMs: NOW + 300 });
			await Promise.resolve();
			await Promise.resolve();
			olderReq?.({ eventSumProb: 1.2, observedAtMs: NOW + 400 });
			await Promise.resolve();
			await Promise.resolve();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.01);
			expect(feed.current()?.externalSignals?.eventSumProbObservedAtMs).toBe(
				NOW + 300,
			);

			// Dropping back to 1.01 <= 1.03 resumes two-sided quoting.
			const healthyPlan = planRewardsOverlay(
				{
					...overroundInput,
					tokens: overroundInput.tokens.map((t) => ({
						...t,
						book: t.book ? { ...t.book, bestBid: 0.49, bestAsk: 0.51 } : null,
					})),
					account: {
						holdings: [],
						foreignExposure: [],
						observedAtMs: NOW + 200,
					},
					ownOrders: [],
					externalSignals: feed.current()?.externalSignals,
				},
				shieldCfg as never,
			);
			expect(healthyPlan.status).toBe("quoted");
			expect(healthyPlan.intents).toHaveLength(2);

			// Throw and null failure never reject refresh() or overwrite cached value.
			nextBehavior = () => Promise.reject(new Error("gamma_down"));
			await expect(feed.refresh()).resolves.toBeUndefined();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.01);

			nextBehavior = () => Promise.resolve(null);
			await feed.refresh();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.01);

			// Older observedAtMs on subsequent live read is ignored.
			nextBehavior = () =>
				Promise.resolve({ eventSumProb: 1.09, observedAtMs: NOW + 200 });
			await feed.refresh();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.01);

			// { eventSumProb: null, observedAtMs } clears cleanly.
			nextBehavior = () =>
				Promise.resolve({ eventSumProb: null, observedAtMs: NOW + 500 });
			await feed.refresh();
			expect(feed.current()?.externalSignals?.eventSumProb).toBeNull();
			expect(feed.current()?.externalSignals?.eventSumProbObservedAtMs).toBe(
				NOW + 500,
			);

			// TTL-hit identical (value, observedAtMs) skips redundant subscriber emit.
			const emitCountBeforeDup = onUpdate.mock.calls.length;
			await feed.refresh();
			expect(onUpdate).toHaveBeenCalledTimes(emitCountBeforeDup);

			// Failed newer read (null) must NOT drop a valid older in-flight read.
			nextBehavior = undefined;
			eventSumProbTimer();
			eventSumProbTimer();
			const validOlderReq = pendingResolvers.shift();
			const failedNewerReq = pendingResolvers.shift();
			failedNewerReq?.(null);
			await Promise.resolve();
			await Promise.resolve();
			validOlderReq?.({
				eventSumProb: 1.07,
				observedAtMs: NOW + 60_000,
			});
			await Promise.resolve();
			await Promise.resolve();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.07);
			expect(feed.current()?.externalSignals?.eventSumProbObservedAtMs).toBe(
				NOW + 60_000,
			);

			// Stopped feed ignores late in-flight read and clears all 3 timers.
			nextBehavior = undefined;
			eventSumProbTimer();
			const lateReq = pendingResolvers.shift();
			feed.stop();
			expect(clearIntervalFn).toHaveBeenCalledTimes(3);
			lateReq?.({ eventSumProb: 1.5, observedAtMs: NOW + 999_999 });
			await Promise.resolve();
			await Promise.resolve();
			expect(feed.current()?.externalSignals?.eventSumProb).toBe(1.07);

			// Blank eventSlug never invokes readEventSumProb.
			const blankSpy = vi.fn();
			const blankFeed = createRewardsFactsFeed({
				assignment: BASE_ASSIGNMENT,
				rewardsMeta: { maxSpreadCents: 4, minSizeShares: 5 },
				endDateMs: FUTURE_END,
				eventSlug: "   ",
				readEventSumProb: blankSpy,
				books: { subscribe: () => () => {} },
				readRestBookTop: () => Promise.resolve(null),
				readMetadata: () => Promise.resolve(null),
				setInterval: (() => 1) as unknown as typeof globalThis.setInterval,
				clearInterval: (() => {}) as unknown as typeof globalThis.clearInterval,
			});
			await blankFeed.refresh();
			expect(blankSpy).not.toHaveBeenCalled();
			blankFeed.stop();
		});
	});
});
