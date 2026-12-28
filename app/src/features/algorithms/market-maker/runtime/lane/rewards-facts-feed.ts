// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@features/algorithms/market-maker/runtime/lane/rewards-facts-feed`
 * Purpose: Market-facts feed for converged non-sports Liquidity Rewards /
 *   METAR weather markets (`task.1791071367`, `rewards-maker-design` §11b).
 *   Composes WS books, an injected 15s REST `/book` fallback (with top-of-book
 *   share sizes), 30s token metadata reads, and an injected METAR weather-floor
 *   port into `MarketMakerMarketFacts`.
 * Scope: Feature logic behind pure injected ports. ZERO imports from
 *   `@/adapters`, `@/bootstrap`, or `@/app` (`algorithm-plugin-contract.test.ts`).
 *   Zero env/mode forks (`NO_ENV_FORK`).
 * Invariants:
 *   - PLANNER_OWNS_ITS_TYPES — planner sees only `MarketMakerMarketFacts`.
 *   - GENERATION_GUARDED_REST — REST `/book` fallback never overwrites a newer
 *     WS book update received while the HTTP request was in flight.
 *   - FAIL_SAFE_WEATHER — unparseable stations or missing weather state yield
 *     `weatherFloor: null`; METAR errors never crash the feed.
 * Side-effects: one WS book subscription, two unref'd refresh timers.
 * Links: https://poly.cognidao.org/knowledge/rewards-maker-design,
 *   work/items/task.1791071367
 * @public
 */

import type {
	MarketMakerBookTop,
	MarketMakerTokenMetadata,
} from "../../planner/plan";
import type {
	MarketMakerRewardsFacts,
	MarketMakerWeatherFloorFact,
} from "../../rewards-overlay";
import type { MarketMakerAssignment, MarketMakerMarketFacts } from "../runtime";
import type {
	MarketMakerBookSource,
	MarketMakerBookUpdate,
	MarketMakerFactsFeedHandle,
	MarketMakerMetadataReader,
} from "./facts-feed";

export const REWARDS_FACTS_FEED_DEFAULTS = {
	restBookRefreshMs: 15_000,
	metadataRefreshMs: 25_000,
} as const;

export interface RewardsRestBookTop {
	readonly bestBid: number;
	readonly bestBidShares: number;
	readonly bestAsk: number;
	readonly bestAskShares: number;
}

export type RewardsRestBookTopReader = (
	tokenId: string,
) => Promise<RewardsRestBookTop | null>;

export interface RewardsWeatherMarketSpec {
	readonly icao: string;
	readonly dayStartUtcMs: number;
	readonly dayEndUtcMs: number;
	readonly unit: "C" | "F";
	readonly bracketMaxInclusive: number;
}

export interface RewardsWeatherFloorState extends MarketMakerWeatherFloorFact {
	readonly observedAtMs: number | null;
}

export interface RewardsWeatherFloorSubscription {
	current(): RewardsWeatherFloorState | null;
	stop(): void;
}

export interface RewardsWeatherFloorPort {
	register(
		spec: RewardsWeatherMarketSpec,
		onUpdate: (observedAtMs: number) => void,
	): RewardsWeatherFloorSubscription;
}

export type RewardsWeatherSpecParser = (input: {
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
}) => RewardsWeatherMarketSpec | null;

export type RewardsWeatherExpectationChecker = (input: {
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
}) => boolean;

export interface RewardsFactsFeedInit {
	readonly assignment: MarketMakerAssignment;
	readonly rewardsMeta: MarketMakerRewardsFacts | null;
	readonly endDateMs: number | null;
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
	readonly eventSumProb?: number | null | undefined;
	readonly eventSumProbObservedAtMs?: number | null | undefined;
	readonly books: MarketMakerBookSource;
	readonly readRestBookTop: RewardsRestBookTopReader;
	readonly readMetadata: MarketMakerMetadataReader;
	readonly weatherFloorPort?: RewardsWeatherFloorPort | null | undefined;
	readonly expectsWeatherFloor?:
		| RewardsWeatherExpectationChecker
		| null
		| undefined;
	readonly parseWeatherSpec?: RewardsWeatherSpecParser | null | undefined;
	readonly restBookRefreshMs?: number | undefined;
	readonly metadataRefreshMs?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly setInterval?: typeof globalThis.setInterval | undefined;
	readonly clearInterval?: typeof globalThis.clearInterval | undefined;
}

interface TokenSlotState {
	readonly tokenId: string;
	readonly outcome: string;
	book: MarketMakerBookTop | null;
	unavailableReason: string | null;
	metadata: MarketMakerTokenMetadata | null;
	generation: number;
}

export function createRewardsFactsFeed(
	init: RewardsFactsFeedInit,
): MarketMakerFactsFeedHandle {
	const now = init.now ?? Date.now;
	const setIntervalFn = init.setInterval ?? globalThis.setInterval;
	const clearIntervalFn = init.clearInterval ?? globalThis.clearInterval;
	const restBookRefreshMs =
		init.restBookRefreshMs ?? REWARDS_FACTS_FEED_DEFAULTS.restBookRefreshMs;
	const metadataRefreshMs =
		init.metadataRefreshMs ?? REWARDS_FACTS_FEED_DEFAULTS.metadataRefreshMs;

	const slots: TokenSlotState[] = init.assignment.tokens.map((t) => ({
		tokenId: t.tokenId,
		outcome: t.outcome,
		book: null,
		unavailableReason: null,
		metadata: null,
		generation: 0,
	}));
	const slotByToken = new Map(slots.map((s) => [s.tokenId, s]));
	const listeners = new Set<(observedAtMs: number) => void>();
	let stopped = false;

	const emit = (observedAtMs: number) => {
		if (stopped) return;
		for (const listener of listeners) listener(observedAtMs);
	};

	const applyBookUpdate = (update: MarketMakerBookUpdate) => {
		if (stopped) return;
		const slot = slotByToken.get(update.tokenId);
		if (!slot) return;
		slot.generation += 1;
		slot.book = update.book;
		slot.unavailableReason = update.book ? null : update.unavailableReason;
		emit(update.observedAtMs);
	};

	const refreshRestBooks = async () => {
		if (stopped) return;
		const startGens = slots.map((s) => s.generation);
		const results = await Promise.all(
			slots.map((s) => init.readRestBookTop(s.tokenId).catch(() => null)),
		);
		if (stopped) return;
		const atMs = now();
		let changed = false;
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i];
			const next = results[i];
			if (!slot || !next || slot.generation !== startGens[i]) continue;
			slot.book = {
				bestBid: next.bestBid,
				bestBidShares: next.bestBidShares,
				bestAsk: next.bestAsk,
				bestAskShares: next.bestAskShares,
				observedAtMs: atMs,
			};
			slot.unavailableReason = null;
			changed = true;
		}
		if (changed) emit(atMs);
	};

	const refreshMetadata = async () => {
		if (stopped) return;
		const results = await Promise.all(
			slots.map((s) =>
				init
					.readMetadata(init.assignment.conditionId, s.tokenId)
					.catch(() => null),
			),
		);
		if (stopped) return;
		let latestObservedAtMs: number | null = null;
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i];
			const meta = results[i];
			if (!slot || !meta) continue;
			slot.metadata = meta;
			if (
				latestObservedAtMs === null ||
				meta.observedAtMs > latestObservedAtMs
			) {
				latestObservedAtMs = meta.observedAtMs;
			}
		}
		if (latestObservedAtMs !== null) emit(latestObservedAtMs);
	};

	// Seed immediately from cached WS state if present before subscribing.
	const tokenIds = slots.map((s) => s.tokenId);
	if (init.books.current) {
		for (const slot of slots) {
			const snap = init.books.current(slot.tokenId);
			if (snap) {
				slot.generation += 1;
				slot.book = snap.book;
				slot.unavailableReason = snap.book ? null : snap.unavailableReason;
			}
		}
	}
	const unsubBooks = init.books.subscribe(tokenIds, applyBookUpdate);

	const weatherSpec =
		init.weatherFloorPort && init.parseWeatherSpec
			? init.parseWeatherSpec({
					resolutionSource: init.resolutionSource,
					groupItemTitle: init.groupItemTitle,
					question: init.question,
				})
			: null;
	const weatherStationExpected = init.expectsWeatherFloor
		? init.expectsWeatherFloor({
				resolutionSource: init.resolutionSource,
				groupItemTitle: init.groupItemTitle,
				question: init.question,
			})
		: weatherSpec !== null;
	const weatherSub =
		weatherSpec && init.weatherFloorPort
			? init.weatherFloorPort.register(weatherSpec, (observedAtMs) => {
					emit(observedAtMs);
				})
			: null;

	const restTimer = setIntervalFn(() => {
		void refreshRestBooks();
	}, restBookRefreshMs);
	(restTimer as { unref?: () => void }).unref?.();
	const metaTimer = setIntervalFn(() => {
		void refreshMetadata();
	}, metadataRefreshMs);
	(metaTimer as { unref?: () => void }).unref?.();

	let inFlightRefresh: Promise<void> | null = null;
	const refresh = (): Promise<void> => {
		if (inFlightRefresh) return inFlightRefresh;
		inFlightRefresh = Promise.all([refreshRestBooks(), refreshMetadata()]).then(
			() => {
				inFlightRefresh = null;
			},
			() => {
				inFlightRefresh = null;
			},
		);
		return inFlightRefresh;
	};
	void refresh();

	return {
		current(): MarketMakerMarketFacts | null {
			const weatherState = weatherSub?.current() ?? null;
			return {
				conditionId: init.assignment.conditionId,
				tokens: slots.map((s) => ({
					tokenId: s.tokenId,
					outcome: s.outcome,
					book: s.book,
					metadata: s.metadata,
				})),
				game: null,
				...(init.rewardsMeta ? { rewards: init.rewardsMeta } : {}),
				...(init.endDateMs !== null && Number.isFinite(init.endDateMs)
					? { endDateMs: init.endDateMs }
					: {}),
				externalSignals: {
					weatherFloor: weatherState
						? {
								unit: weatherState.unit,
								bracketMaxInclusive: weatherState.bracketMaxInclusive,
								observedHigh: weatherState.observedHigh,
							}
						: null,
					weatherObservedAtMs: weatherState?.observedAtMs ?? null,
					...(weatherStationExpected ? { weatherStationExpected: true } : {}),
					...(init.eventSumProb !== undefined
						? { eventSumProb: init.eventSumProb }
						: {}),
					...(init.eventSumProbObservedAtMs !== undefined
						? { eventSumProbObservedAtMs: init.eventSumProbObservedAtMs }
						: {}),
				},
			};
		},
		subscribe(onChange) {
			listeners.add(onChange);
			return () => {
				listeners.delete(onChange);
			};
		},
		bookQuality() {
			const map: Record<string, string | null> = {};
			for (const slot of slots) {
				map[slot.tokenId] = slot.book ? null : slot.unavailableReason;
			}
			return map;
		},
		stop() {
			if (stopped) return;
			stopped = true;
			clearIntervalFn(restTimer);
			clearIntervalFn(metaTimer);
			unsubBooks();
			weatherSub?.stop();
			listeners.clear();
		},
		refresh,
	};
}
