// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// SPDX-FileCopyrightText: 2026 Cogni-DAO

/**
 * Module: `@adapters/server/market-data/kalshi-fair-value-feed`
 * Purpose: Process-singleton-safe live Kalshi WS v2 `orderbook_delta` adapter
 *   implementing `MarketMakerExternalFairPort` for opt-in `v3` market-maker lanes.
 * Scope: Server-side adapter I/O only. Zero planner imports, zero config knobs,
 *   zero `ticker` channel subscriptions (uses `orderbook_delta` exclusively).
 * Invariants:
 *   - DISABLED_WITHOUT_KEYS: zero REST/WS/resolve calls when `KALSHI_API_KEY` or
 *     `KALSHI_API_SECRET` is missing (`state: "disabled"`, `credentials_missing`).
 *   - LAZY_AND_EMPTY_CLOSED: connects only once >= 1 `sd=1s` NFL/CFB/NHL market
 *     matches; unsubscribes and closes WS immediately when `subs.size === 0`.
 *   - RUNTIME_DECIDES_NOTHING: emits raw oriented Stoikov micro-price
 *     `{ pStar, sigmaModel: null, observedAtMs, sourceId: "kalshi_orderbook:orderbook_delta" }`
 *     and fails closed to `null` on pre-snapshot, crossed, zero-size, `seq_gap`,
 *     disconnect, or unmap. Zero thresholds or staleness policies.
 *   - TRANSPORT_LIVENESS_SEPARATION: stores `lastBookChangeAtMs` separately
 *     from socket liveness; `current()` advances `observedAtMs` to
 *     `liveness.lastLiveAtMs` only when `KalshiWsClient.getLiveness()` proves
 *     a valid frame or RFC 6455 `pong` on the same `connectionEpoch` — never
 *     fabricates from exchange `ts` or `now()`.
 *   - ZERO_MS_PUSH: no `500 ms` emit throttle; pushes synchronously on initial
 *     snapshot, BBO tick change, `|ΔmicroPrice| >= 5e-4`, or valid -> `null`.
 *   - ZERO_SECRET_LOGS: emits state, ticker_count, reconnect_attempt, error_code,
 *     expected_seq, got_seq, sid, frame_type, update_in_flight,
 *     liveness_age_ms, book_change_age_ms only.
 * Side-effects: outbound Kalshi REST `/events` and WS v2 `orderbook_delta` reads.
 * Links: https://poly.cognidao.org/knowledge/poly-sports-data-feeds,
 *   work/items/task.1791071406
 * @public
 */

import type { VenueStreamState } from "@cogni/poly-market-provider";
import {
	DEFAULT_SD1S_MAX_MARKETS,
	extractPolySd1sCandidate,
	KALSHI_ORDERBOOK_MAX_LEVELS_PER_SIDE,
	KALSHI_ORDERBOOK_MICRO_EPS,
	KALSHI_ORDERBOOK_PRICE_SCALE,
	KALSHI_SD1S_SERIES_BY_SPORT,
	KalshiAdapter,
	type KalshiEventMarket,
	KalshiOrderbookBook,
	type KalshiOrderbookFrame,
	KalshiRateLimitError,
	type KalshiSd1sMatch,
	KalshiWsClient,
	type KalshiWsLiveness,
	type KalshiWsResyncReason,
	type KalshiWsStateEvent,
	matchPolymarketToKalshiSd1s,
	type PolySd1sCandidate,
	requiredKalshiSd1sSeriesForCandidates,
} from "@cogni/poly-market-provider/adapters/kalshi";
import type {
	MarketMakerExternalFairFact,
	MarketMakerExternalFairMarketInfo,
	MarketMakerExternalFairPort,
	MarketMakerExternalFairSubscription,
} from "@/features/algorithms/market-maker/runtime";
import { EVENT_NAMES } from "@/shared/observability/events";
import { polyKalshiWsPongTimeoutsTotal } from "@/shared/observability/server/metrics";
import type { KalshiStreamLogger } from "./kalshi-volatility-stream";

export const KALSHI_ORDERBOOK_SOURCE_ID = "kalshi_orderbook:orderbook_delta";

const DEFAULT_RECONCILE_MS = 30_000;
const DEFAULT_REGISTER_COALESCE_MS = 50;
const DEFAULT_REST_TIMEOUT_MS = 10_000;
const DEFAULT_EVENTS_LIMIT = 50;
const INITIAL_REST_BACKOFF_MS = 1_000;
const MAX_REST_BACKOFF_MS = 60_000;
const ORDERBOOK_WS_MAX_BACKOFF_MS = 60_000;

export interface KalshiFairValueWsClientLike {
	getState(): VenueStreamState;
	getLiveness?(): KalshiWsLiveness | null;
	subscribeTickers(tickers: readonly string[]): void;
	start(): void;
	stop(): void;
}

export interface KalshiFairValueFeedConfig {
	readonly apiKey?: string | undefined;
	readonly apiSecret?: string | undefined;
	readonly logger: KalshiStreamLogger;
	readonly stateEventName?: string;
	readonly adapter?: Pick<KalshiAdapter, "listSeriesEvents">;
	readonly wsClientFactory?: (callbacks: {
		readonly onOrderbookFrame: (frame: KalshiOrderbookFrame) => void;
		readonly onResync: (reason: KalshiWsResyncReason) => void;
		readonly onStateChange: (event: KalshiWsStateEvent) => void;
	}) => KalshiFairValueWsClientLike;
	readonly resolveMarket?: (
		conditionId: string,
	) => Promise<MarketMakerExternalFairMarketInfo | null>;
	readonly maxMarkets?: number;
	readonly maxLevelsPerSide?: number;
	readonly reconcileMs?: number;
	readonly registerCoalesceMs?: number;
	readonly microEps?: number;
	readonly now?: () => number;
	readonly random?: () => number;
}

export interface KalshiFairValueFeed extends MarketMakerExternalFairPort {
	getState(): VenueStreamState;
	close(): void;
}

interface SubEntry {
	readonly conditionId: string;
	market: MarketMakerExternalFairMarketInfo | null;
	resolveAttempted: boolean;
	stopped: boolean;
	readonly onUpdate: (observedAtMs: number) => void;
}

interface LastEmit {
	readonly bidTicks: number;
	readonly askTicks: number;
	readonly microTicks: number;
}

interface StoredFairValueFact {
	readonly pStar: number;
	readonly sigmaModel: null;
	readonly lastBookChangeAtMs: number;
	readonly connectionEpoch: number | null;
	readonly sourceId: string;
}

function noopSubscription(): MarketMakerExternalFairSubscription {
	return {
		current: () => null,
		stop: () => {},
	};
}

export function createKalshiFairValueFeed(
	config: KalshiFairValueFeedConfig,
): KalshiFairValueFeed {
	const now = config.now ?? Date.now;
	const random = config.random ?? Math.random;
	const stateEventName =
		config.stateEventName ?? EVENT_NAMES.POLY_KALSHI_STREAM_STATE;
	const apiKey = config.apiKey?.trim() ?? "";
	const apiSecret = config.apiSecret?.trim() ?? "";
	const hasInjectedTransport = Boolean(
		config.adapter && config.wsClientFactory,
	);
	const hasCreds = Boolean((apiKey && apiSecret) || hasInjectedTransport);
	const maxMarkets = Math.max(1, config.maxMarkets ?? DEFAULT_SD1S_MAX_MARKETS);
	const maxLevelsPerSide = Math.max(
		1,
		config.maxLevelsPerSide ?? KALSHI_ORDERBOOK_MAX_LEVELS_PER_SIDE,
	);
	const reconcileMs = Math.max(
		1_000,
		config.reconcileMs ?? DEFAULT_RECONCILE_MS,
	);
	const registerCoalesceMs = Math.max(
		0,
		config.registerCoalesceMs ?? DEFAULT_REGISTER_COALESCE_MS,
	);
	const microEpsTicks = Math.max(
		0,
		Math.round(
			(config.microEps ?? KALSHI_ORDERBOOK_MICRO_EPS) *
				KALSHI_ORDERBOOK_PRICE_SCALE,
		),
	);

	let currentState: VenueStreamState = "disabled";
	let closed = false;
	let wsClientRef: KalshiFairValueWsClientLike | null = null;
	const latestFactsByCid = new Map<string, StoredFairValueFact>();

	function ageDiagnostics(): {
		readonly liveness_age_ms: number | null;
		readonly book_change_age_ms: number | null;
	} {
		const atMs = now();
		const liveness = wsClientRef?.getLiveness?.() ?? null;
		const livenessAgeMs =
			liveness !== null ? Math.max(0, atMs - liveness.lastLiveAtMs) : null;
		let minBookAgeMs: number | null = null;
		for (const fact of latestFactsByCid.values()) {
			const ageMs = Math.max(0, atMs - fact.lastBookChangeAtMs);
			if (minBookAgeMs === null || ageMs < minBookAgeMs) {
				minBookAgeMs = ageMs;
			}
		}
		return {
			liveness_age_ms: livenessAgeMs,
			book_change_age_ms: minBookAgeMs,
		};
	}

	function logState(event: KalshiWsStateEvent): void {
		currentState = event.state;
		if (event.errorCode === "pong_timeout") {
			polyKalshiWsPongTimeoutsTotal.inc({ channel: "orderbook_delta" });
		}
		const ages = wsClientRef ? ageDiagnostics() : null;
		config.logger.info(
			{
				event: stateEventName,
				state: event.state,
				ticker_count: event.tickerCount,
				reconnect_attempt: event.reconnectAttempt,
				...(event.errorCode ? { error_code: event.errorCode } : {}),
				...(event.expectedSeq !== undefined
					? { expected_seq: event.expectedSeq }
					: {}),
				...(event.gotSeq !== undefined ? { got_seq: event.gotSeq } : {}),
				...(event.sid !== undefined ? { sid: event.sid } : {}),
				...(event.frameType !== undefined
					? { frame_type: event.frameType }
					: {}),
				...(event.updateInFlight !== undefined
					? { update_in_flight: event.updateInFlight }
					: {}),
				...(ages !== null ? ages : {}),
			},
			stateEventName,
		);
	}

	if (!hasCreds) {
		logState({
			state: "disabled",
			tickerCount: 0,
			reconnectAttempt: 0,
			errorCode: "credentials_missing",
		});
		return {
			getState: () => "disabled",
			register: () => noopSubscription(),
			close: () => {
				closed = true;
			},
		};
	}

	const subs = new Set<SubEntry>();
	let matchesByTicker = new Map<string, KalshiSd1sMatch>();
	let matchesByCid = new Map<string, KalshiSd1sMatch>();
	const books = new Map<string, KalshiOrderbookBook>();
	const lastEmit = new Map<string, LastEmit>();

	let reconciling = false;
	let pendingReconcile = false;
	let restBackoffMs = 0;
	let rateLimitedUntilMs = 0;
	let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
	let reconcileTimer: ReturnType<typeof setTimeout> | null = null;

	function notifyCondition(conditionId: string, observedAtMs: number): void {
		for (const sub of subs) {
			if (sub.stopped || sub.conditionId !== conditionId) continue;
			try {
				sub.onUpdate(observedAtMs);
			} catch {
				// Isolate listener failures.
			}
		}
	}

	function handleResync(_reason: KalshiWsResyncReason): void {
		books.clear();
		lastEmit.clear();
		if (latestFactsByCid.size === 0) return;
		const invalidated = [...latestFactsByCid.keys()];
		latestFactsByCid.clear();
		const atMs = now();
		for (const cid of invalidated) {
			notifyCondition(cid, atMs);
		}
	}

	function handleOrderbookFrame(frame: KalshiOrderbookFrame): void {
		if (closed) return;
		const match = matchesByTicker.get(frame.marketTicker);
		if (!match) return;

		let book = books.get(frame.marketTicker);
		const isSnapshot = frame.type === "orderbook_snapshot";
		if (isSnapshot) {
			if (!book) {
				book = new KalshiOrderbookBook(maxLevelsPerSide);
				books.set(frame.marketTicker, book);
			}
			book.applySnapshot(frame.msg);
		} else {
			if (!book?.applyDelta(frame.msg)) {
				return;
			}
		}

		// Single `inverted` flip on raw WS frames to orient micro-price to outcomes[0].
		const top = book.topOfBook(match.inverted);
		if (top === null) {
			if (latestFactsByCid.delete(match.conditionId)) {
				lastEmit.delete(frame.marketTicker);
				notifyCondition(match.conditionId, now());
			}
			return;
		}

		const bidTicks = Math.round(top.bestBid * KALSHI_ORDERBOOK_PRICE_SCALE);
		const askTicks = Math.round(top.bestAsk * KALSHI_ORDERBOOK_PRICE_SCALE);
		const microTicks = Math.round(
			top.microPrice * KALSHI_ORDERBOOK_PRICE_SCALE,
		);
		const prev = lastEmit.get(frame.marketTicker);
		if (!isSnapshot && prev !== undefined) {
			const bboChanged =
				bidTicks !== prev.bidTicks || askTicks !== prev.askTicks;
			const microChanged =
				Math.abs(microTicks - prev.microTicks) >= microEpsTicks;
			if (!bboChanged && !microChanged) {
				return;
			}
		}

		// Pod receipt wall-clock only — never exchange ts; pong liveness applied at read time.
		const lastBookChangeAtMs = now();
		const connectionEpoch =
			frame.connectionEpoch ??
			wsClientRef?.getLiveness?.()?.connectionEpoch ??
			null;
		lastEmit.set(frame.marketTicker, { bidTicks, askTicks, microTicks });
		latestFactsByCid.set(match.conditionId, {
			pStar: top.microPrice,
			sigmaModel: null,
			lastBookChangeAtMs,
			connectionEpoch,
			sourceId: KALSHI_ORDERBOOK_SOURCE_ID,
		});
		notifyCondition(match.conditionId, lastBookChangeAtMs);
	}

	const adapter: Pick<KalshiAdapter, "listSeriesEvents"> =
		config.adapter ??
		new KalshiAdapter({
			credentials: { apiKey, apiSecret },
		});

	const wsClient: KalshiFairValueWsClientLike = config.wsClientFactory
		? config.wsClientFactory({
				onOrderbookFrame: handleOrderbookFrame,
				onResync: handleResync,
				onStateChange: (ev) => logState(ev),
			})
		: new KalshiWsClient({
				apiKey,
				apiSecret,
				channel: "orderbook_delta",
				maxTickers: maxMarkets,
				maxBackoffMs: ORDERBOOK_WS_MAX_BACKOFF_MS,
				now,
				random,
				onOrderbookFrame: handleOrderbookFrame,
				onResync: handleResync,
				onStateChange: (ev) => logState(ev),
			});
	wsClientRef = wsClient;

	function clearTimers(): void {
		if (coalesceTimer !== null) {
			clearTimeout(coalesceTimer);
			coalesceTimer = null;
		}
		if (reconcileTimer !== null) {
			clearTimeout(reconcileTimer);
			reconcileTimer = null;
		}
	}

	function scheduleNextReconcile(delayMs: number): void {
		if (closed || subs.size === 0) return;
		if (reconcileTimer !== null) {
			clearTimeout(reconcileTimer);
			reconcileTimer = null;
		}
		reconcileTimer = setTimeout(() => {
			reconcileTimer = null;
			void reconcileOnce();
		}, delayMs);
		(reconcileTimer as { unref?: () => void }).unref?.();
	}

	function scheduleCoalescedReconcile(): void {
		if (closed || subs.size === 0) return;
		if (now() < rateLimitedUntilMs) return;
		if (reconciling) {
			pendingReconcile = true;
			return;
		}
		if (registerCoalesceMs <= 0) {
			void reconcileOnce();
			return;
		}
		if (coalesceTimer !== null) return;
		coalesceTimer = setTimeout(() => {
			coalesceTimer = null;
			if (closed || subs.size === 0 || now() < rateLimitedUntilMs) return;
			if (reconciling) {
				pendingReconcile = true;
			} else {
				void reconcileOnce();
			}
		}, registerCoalesceMs);
		(coalesceTimer as { unref?: () => void }).unref?.();
	}

	function stopSocketAndClearState(): void {
		matchesByTicker = new Map();
		matchesByCid = new Map();
		books.clear();
		lastEmit.clear();
		latestFactsByCid.clear();
		wsClient.subscribeTickers([]);
		if (wsClient.getState() !== "disabled") {
			wsClient.stop();
		}
	}

	function applyMatches(nextByTicker: Map<string, KalshiSd1sMatch>): void {
		const nextByCid = new Map<string, KalshiSd1sMatch>();
		for (const match of nextByTicker.values()) {
			nextByCid.set(match.conditionId, match);
		}

		const invalidatedCids: string[] = [];
		for (const [prevTicker, prevMatch] of matchesByTicker.entries()) {
			const nextMatch = nextByTicker.get(prevTicker);
			if (
				!nextMatch ||
				nextMatch.conditionId !== prevMatch.conditionId ||
				nextMatch.inverted !== prevMatch.inverted
			) {
				books.delete(prevTicker);
				lastEmit.delete(prevTicker);
			}
		}
		for (const [cid, prevMatch] of matchesByCid.entries()) {
			const nextMatch = nextByCid.get(cid);
			if (
				!nextMatch ||
				nextMatch.kalshiTicker !== prevMatch.kalshiTicker ||
				nextMatch.inverted !== prevMatch.inverted
			) {
				if (latestFactsByCid.delete(cid)) {
					invalidatedCids.push(cid);
				}
			}
		}

		matchesByTicker = nextByTicker;
		matchesByCid = nextByCid;

		const tickers = [...nextByTicker.keys()];
		if (tickers.length === 0) {
			wsClient.subscribeTickers([]);
			if (wsClient.getState() !== "disabled") {
				wsClient.stop();
			}
		} else {
			// Populate desiredTickers before start() so synchronous open mocks subscribe immediately.
			wsClient.subscribeTickers(tickers);
			if (wsClient.getState() === "disabled") {
				wsClient.start();
			}
		}

		if (invalidatedCids.length > 0) {
			const atMs = now();
			for (const cid of invalidatedCids) {
				notifyCondition(cid, atMs);
			}
		}
	}

	function collectCandidates(): readonly PolySd1sCandidate[] {
		const seen = new Set<string>();
		const out: PolySd1sCandidate[] = [];
		for (const sub of subs) {
			if (sub.stopped || !sub.market || seen.has(sub.conditionId)) continue;
			seen.add(sub.conditionId);
			const extracted = extractPolySd1sCandidate({
				conditionId: sub.conditionId,
				seriesSlug: sub.market.seriesSlug ?? null,
				eventSlug: sub.market.eventSlug,
				slug: sub.market.marketSlug ?? null,
				sportsMarketType: sub.market.sportsMarketType,
				eventTitle: sub.market.eventTitle ?? null,
				question: sub.market.marketTitle ?? null,
				outcomes: sub.market.outcomes,
				gameStartMs: sub.market.gameStartMs,
				endDate: sub.market.endDate ?? null,
			});
			if (extracted.candidate) {
				out.push(extracted.candidate);
			}
		}
		return out;
	}

	async function reconcileOnce(): Promise<void> {
		if (closed || reconciling || subs.size === 0) return;
		reconciling = true;
		let rateLimited = false;
		let retryAfterMs: number | null = null;
		try {
			const candidates = collectCandidates();
			if (candidates.length === 0) {
				applyMatches(new Map());
				return;
			}
			const seriesList = requiredKalshiSd1sSeriesForCandidates(candidates);
			if (seriesList.length === 0) {
				applyMatches(new Map());
				return;
			}

			const kalshiMarkets: KalshiEventMarket[] = [];
			const succeededSeries = new Set<string>();
			const failedSeries = new Set<string>();

			for (let idx = 0; idx < seriesList.length; idx++) {
				const series = seriesList[idx] as string;
				if (closed || subs.size === 0) return;
				try {
					const events = await adapter.listSeriesEvents([series], {
						limitPerSeries: DEFAULT_EVENTS_LIMIT,
						timeoutMs: DEFAULT_REST_TIMEOUT_MS,
					});
					kalshiMarkets.push(...events);
					succeededSeries.add(series);
				} catch (err) {
					if (err instanceof KalshiRateLimitError) {
						rateLimited = true;
						retryAfterMs = err.retryAfterMs;
						for (let j = idx; j < seriesList.length; j++) {
							failedSeries.add(seriesList[j] as string);
						}
						config.logger.warn(
							{
								event: stateEventName,
								state: currentState,
								ticker_count: matchesByTicker.size,
								error_code: "rest_429",
								...(retryAfterMs !== null
									? { retry_after_ms: retryAfterMs }
									: {}),
							},
							"kalshi events fetch rate limited; backing off",
						);
						break;
					}
					failedSeries.add(series);
					config.logger.warn(
						{
							event: stateEventName,
							state: currentState,
							ticker_count: matchesByTicker.size,
							error_code: err instanceof Error ? err.name : "rest_error",
						},
						"kalshi events fetch failed",
					);
				}
			}

			if (closed || subs.size === 0) return;
			if (succeededSeries.size === 0) {
				return;
			}

			const heldCids = new Set(candidates.map((c) => c.conditionId));
			const sticky = new Set(matchesByCid.keys());
			const succeededCandidates = candidates.filter((c) =>
				succeededSeries.has(
					KALSHI_SD1S_SERIES_BY_SPORT[c.sport][c.sportsMarketType],
				),
			);
			const freshByCid = matchPolymarketToKalshiSd1s(
				succeededCandidates,
				kalshiMarkets,
				{
					maxMarkets: Math.max(maxMarkets, candidates.length),
					stickyConditionIds: sticky,
				},
			);

			const mergedByCid = new Map<string, KalshiSd1sMatch>(freshByCid);
			const usedTickers = new Set(
				[...mergedByCid.values()].map((m) => m.kalshiTicker),
			);
			for (const prevMatch of matchesByCid.values()) {
				if (
					failedSeries.has(prevMatch.seriesTicker) &&
					heldCids.has(prevMatch.conditionId) &&
					!mergedByCid.has(prevMatch.conditionId) &&
					!usedTickers.has(prevMatch.kalshiTicker)
				) {
					mergedByCid.set(prevMatch.conditionId, prevMatch);
					usedTickers.add(prevMatch.kalshiTicker);
				}
			}

			if (mergedByCid.size > maxMarkets) {
				const ordered = [...mergedByCid.keys()].sort((a, b) => {
					const sa = sticky.has(a) ? 0 : 1;
					const sb = sticky.has(b) ? 0 : 1;
					if (sa !== sb) return sa - sb;
					return a < b ? -1 : a > b ? 1 : 0;
				});
				const trimmed = new Map<string, KalshiSd1sMatch>();
				for (const cid of ordered.slice(0, maxMarkets)) {
					const match = mergedByCid.get(cid);
					if (match) trimmed.set(cid, match);
				}
				mergedByCid.clear();
				for (const [cid, match] of trimmed) mergedByCid.set(cid, match);
			}

			const nextByTicker = new Map<string, KalshiSd1sMatch>();
			for (const match of mergedByCid.values()) {
				nextByTicker.set(match.kalshiTicker, match);
			}
			applyMatches(nextByTicker);
		} finally {
			reconciling = false;
			if (!closed && subs.size > 0) {
				if (rateLimited) {
					pendingReconcile = false;
					if (coalesceTimer !== null) {
						clearTimeout(coalesceTimer);
						coalesceTimer = null;
					}
					const base =
						restBackoffMs <= 0
							? INITIAL_REST_BACKOFF_MS
							: Math.min(MAX_REST_BACKOFF_MS, restBackoffMs * 2);
					restBackoffMs = Math.min(
						MAX_REST_BACKOFF_MS,
						retryAfterMs !== null ? Math.max(base, retryAfterMs) : base,
					);
					const jitter = Math.round(restBackoffMs * 0.2 * random());
					const delayMs = Math.min(MAX_REST_BACKOFF_MS, restBackoffMs + jitter);
					rateLimitedUntilMs = now() + delayMs;
					scheduleNextReconcile(delayMs);
				} else {
					restBackoffMs = 0;
					rateLimitedUntilMs = 0;
					if (pendingReconcile) {
						pendingReconcile = false;
						scheduleCoalescedReconcile();
					} else {
						scheduleNextReconcile(reconcileMs);
					}
				}
			} else {
				pendingReconcile = false;
			}
		}
	}

	return {
		getState: () => currentState,
		register(rawConditionId, market, onUpdate) {
			if (closed) return noopSubscription();
			const conditionId = rawConditionId.trim().toLowerCase();
			if (!conditionId) return noopSubscription();
			const entry: SubEntry = {
				conditionId,
				market,
				resolveAttempted: false,
				stopped: false,
				onUpdate,
			};
			subs.add(entry);

			if (market === null && config.resolveMarket) {
				entry.resolveAttempted = true;
				void config
					.resolveMarket(conditionId)
					.then((resolved) => {
						if (closed || entry.stopped || !resolved) return;
						entry.market = resolved;
						scheduleCoalescedReconcile();
					})
					.catch(() => {
						// Fail closed on recovery metadata failure.
					});
			} else if (market !== null) {
				scheduleCoalescedReconcile();
			}

			return {
				current(): MarketMakerExternalFairFact | null {
					if (entry.stopped || closed) return null;
					const stored = latestFactsByCid.get(conditionId);
					if (!stored) return null;
					const liveness = wsClient.getLiveness?.() ?? null;
					const observedAtMs =
						liveness !== null &&
						stored.connectionEpoch !== null &&
						liveness.connectionEpoch === stored.connectionEpoch &&
						liveness.lastLiveAtMs > stored.lastBookChangeAtMs
							? liveness.lastLiveAtMs
							: stored.lastBookChangeAtMs;
					return {
						pStar: stored.pStar,
						sigmaModel: stored.sigmaModel,
						observedAtMs,
						sourceId: stored.sourceId,
					};
				},
				stop() {
					if (entry.stopped) return;
					entry.stopped = true;
					subs.delete(entry);
					if (subs.size === 0) {
						pendingReconcile = false;
						restBackoffMs = 0;
						rateLimitedUntilMs = 0;
						clearTimers();
						stopSocketAndClearState();
						return;
					}
					let stillHeld = false;
					for (const other of subs) {
						if (other.conditionId === conditionId) {
							stillHeld = true;
							break;
						}
					}
					if (!stillHeld) {
						latestFactsByCid.delete(conditionId);
						const match = matchesByCid.get(conditionId);
						if (match) {
							matchesByCid.delete(conditionId);
							matchesByTicker.delete(match.kalshiTicker);
							books.delete(match.kalshiTicker);
							lastEmit.delete(match.kalshiTicker);
							if (matchesByTicker.size === 0) {
								stopSocketAndClearState();
							} else {
								wsClient.subscribeTickers([...matchesByTicker.keys()]);
							}
						}
					}
				},
			};
		},
		close() {
			if (closed) return;
			closed = true;
			pendingReconcile = false;
			restBackoffMs = 0;
			rateLimitedUntilMs = 0;
			clearTimers();
			subs.clear();
			matchesByTicker.clear();
			matchesByCid.clear();
			books.clear();
			lastEmit.clear();
			latestFactsByCid.clear();
			wsClient.stop();
		},
	};
}
