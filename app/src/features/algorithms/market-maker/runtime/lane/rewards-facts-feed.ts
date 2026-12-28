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
 * Side-effects: one WS book subscription, two unref'd refresh timers (three
 *   when `readEventSumProb` is supplied).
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
	MarketMakerExternalFairMarketInfo,
	MarketMakerExternalFairPort,
	MarketMakerFactsFeedHandle,
	MarketMakerMetadataReader,
} from "./facts-feed";

export const REWARDS_FACTS_FEED_DEFAULTS = {
	restBookRefreshMs: 15_000,
	metadataRefreshMs: 25_000,
	eventSumProbRefreshMs: 20_000,
} as const;

export interface RewardsEventSumProbReading {
	readonly eventSumProb: number | null;
	readonly observedAtMs: number;
}

export type RewardsEventSumProbReader =
	() => Promise<RewardsEventSumProbReading | null>;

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
	readonly eventSlug?: string | null | undefined;
	readonly resolutionSource?: string | null | undefined;
	readonly groupItemTitle?: string | null | undefined;
	readonly question?: string | null | undefined;
	readonly eventSumProb?: number | null | undefined;
	readonly eventSumProbObservedAtMs?: number | null | undefined;
	readonly readEventSumProb?: RewardsEventSumProbReader | null | undefined;
	readonly eventSumProbRefreshMs?: number | undefined;
	readonly books: MarketMakerBookSource;
	readonly readRestBookTop: RewardsRestBookTopReader;
	readonly readMetadata: MarketMakerMetadataReader;
	readonly weatherFloorPort?: RewardsWeatherFloorPort | null | undefined;
	readonly externalFair?: {
		readonly port: MarketMakerExternalFairPort;
		readonly market: MarketMakerExternalFairMarketInfo | null;
	};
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
	const eventSumProbRefreshMs =
		init.eventSumProbRefreshMs ??
		REWARDS_FACTS_FEED_DEFAULTS.eventSumProbRefreshMs;

	const cleanRewardsMeta: MarketMakerRewardsFacts | null = init.rewardsMeta
		? {
				maxSpreadCents: init.rewardsMeta.maxSpreadCents,
				minSizeShares: init.rewardsMeta.minSizeShares,
			}
		: null;
	let eventSumProb: number | null | undefined = init.eventSumProb;
	let eventSumProbObservedAtMs: number | null | undefined =
		init.eventSumProbObservedAtMs;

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
	const eventSlug = init.eventSlug;
	const hasValidSlug =
		eventSlug === undefined ||
		eventSlug === null ||
		eventSlug.trim().length > 0;
	let hasLiveEventSumProb = false;
	let eventSumProbSeq = 0;
	let appliedEventSumProbSeq = 0;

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

	const refreshEventSumProb = async () => {
		if (stopped || !init.readEventSumProb || !hasValidSlug) return;
		const reqSeq = ++eventSumProbSeq;
		const result = await init.readEventSumProb().catch(() => null);
		if (stopped || result === null) return;
		if (!Number.isFinite(result.observedAtMs)) return;
		if (
			result.eventSumProb !== null &&
			(typeof result.eventSumProb !== "number" ||
				!Number.isFinite(result.eventSumProb) ||
				result.eventSumProb <= 0)
		) {
			return;
		}
		if (hasLiveEventSumProb) {
			if (reqSeq <= appliedEventSumProbSeq) return;
			if (
				typeof eventSumProbObservedAtMs === "number" &&
				result.observedAtMs < eventSumProbObservedAtMs
			) {
				return;
			}
		} else if (
			eventSumProbObservedAtMs !== undefined &&
			eventSumProbObservedAtMs !== null &&
			result.observedAtMs < eventSumProbObservedAtMs
		) {
			// Replace static init seed only if values differ or no seed exists;
			// allows first live `_cb` read to replace a stale CDN-cached seed while
			// preserving monotonic rejection of older polls when values already match.
			if (
				eventSumProb !== undefined &&
				eventSumProb !== null &&
				result.eventSumProb !== null &&
				Math.abs(result.eventSumProb - eventSumProb) <= 1e-9
			) {
				return;
			}
		}
		const prevSum = eventSumProb;
		const prevObsMs = eventSumProbObservedAtMs;
		appliedEventSumProbSeq = reqSeq;
		hasLiveEventSumProb = true;
		eventSumProb = result.eventSumProb;
		eventSumProbObservedAtMs = result.observedAtMs;
		const becameFresh =
			prevObsMs === undefined ||
			prevObsMs === null ||
			result.observedAtMs - prevObsMs > eventSumProbRefreshMs * 1.5;
		const sumChanged =
			(prevSum === undefined || prevSum === null) !==
				(result.eventSumProb === null) ||
			(prevSum !== undefined &&
				prevSum !== null &&
				result.eventSumProb !== null &&
				Math.abs(result.eventSumProb - prevSum) > 1e-9);
		if (becameFresh || sumChanged) {
			emit(result.observedAtMs);
		}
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
	const externalFairSub = init.externalFair
		? init.externalFair.port.register(
				init.assignment.conditionId,
				init.externalFair.market,
				(observedAtMs) => {
					if (!stopped) emit(observedAtMs);
				},
			)
		: null;

	const restTimer = setIntervalFn(() => {
		void refreshRestBooks();
	}, restBookRefreshMs);
	(restTimer as { unref?: () => void }).unref?.();
	const metaTimer = setIntervalFn(() => {
		void refreshMetadata();
	}, metadataRefreshMs);
	(metaTimer as { unref?: () => void }).unref?.();
	const eventSumProbTimer = init.readEventSumProb
		? setIntervalFn(() => {
				void refreshEventSumProb();
			}, eventSumProbRefreshMs)
		: null;
	if (eventSumProbTimer !== null) {
		(eventSumProbTimer as { unref?: () => void }).unref?.();
	}

	let inFlightRefresh: Promise<void> | null = null;
	const refresh = (): Promise<void> => {
		if (inFlightRefresh) return inFlightRefresh;
		const tasks: Array<Promise<void>> = [refreshRestBooks(), refreshMetadata()];
		if (init.readEventSumProb) tasks.push(refreshEventSumProb());
		inFlightRefresh = Promise.all(tasks).then(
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
				...(cleanRewardsMeta ? { rewards: cleanRewardsMeta } : {}),
				...(init.endDateMs !== null && Number.isFinite(init.endDateMs)
					? { endDateMs: init.endDateMs }
					: {}),
				...(externalFairSub
					? { externalFair: externalFairSub.current() ?? null }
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
					...(eventSumProb !== undefined ? { eventSumProb } : {}),
					...(eventSumProbObservedAtMs !== undefined
						? { eventSumProbObservedAtMs }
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
			if (eventSumProbTimer !== null) clearIntervalFn(eventSumProbTimer);
			unsubBooks();
			weatherSub?.stop();
			externalFairSub?.stop();
			listeners.clear();
		},
		refresh,
	};
}
